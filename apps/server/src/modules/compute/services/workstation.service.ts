import { activeComputeOwner, lockComputeOwner } from '../../../security/compute-account'
import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import type { z } from 'zod'
import type { Database } from '../../../db'
import { accessNodes, workstations } from '../../../db/schema'
import { type computerAction, type RuntimeSpec } from '../../../lib/computer-runtime'
import { accessCapacity, fits, placementLock, pressure } from './compute-capacity'
import { workstationExpiry as lifetime, ownsComputer as owns } from './compute-fence'
import type { AccessGrant } from './computer-access.service'

type Workstation = typeof workstations.$inferSelect
type Command = z.infer<typeof computerAction>
type Store = Pick<Database, 'update'>
export function transition(m: Workstation, command: Command) {
  const { action } = command
  if (action === 'destroy' || command.generation !== m.generation) return
  const offline = m.phase === 'stopped' && !m.token
  const generation = m.generation + 1
  if (action === 'resize') return offline ? { generation, ...command.spec } : undefined
  if (action === 'start' || action === 'wake') {
    if (!offline || m.desired !== (action === 'wake' ? 'sleeping' : 'stopped')) return
  } else {
    if (
      m.phase === 'draining' ||
      (action === 'stop' ? m.desired === 'stopped' : m.desired !== 'running')
    )
      return
  }
  const desired =
    action === 'sleep'
      ? ('sleeping' as const)
      : action === 'stop'
        ? ('stopped' as const)
        : ('running' as const)
  const phase = m.token
    ? ('draining' as const)
    : desired === 'running'
      ? ('starting' as const)
      : ('stopped' as const)
  return { generation, desired, phase, issue: null, nextCheck: sql`now()` }
}
export async function applyCommand(tx: Store, m: Workstation, command: Command) {
  const update = transition(m, command)
  if (!update) return false
  await tx.update(workstations).set(update).where(eq(workstations.computerId, m.computerId))
  return true
}

export async function advertiseAccess(
  db: Database,
  daemon: string,
  slots: number,
  users: Set<string>,
  capacity: Omit<RuntimeSpec, 'idleMinutes'>,
  drive?: { budget: number; freeMiB: number },
) {
  const data = {
    slots,
    usersAllowed: [...users],
    ...capacity,
    driveBudgetMiB: drive?.budget ?? 0,
    driveFreeMiB: drive?.freeMiB ?? 0,
    expiresAt: sql`clock_timestamp()+interval '15 seconds'`,
  }
  const [advertisement] = await db
    .insert(accessNodes)
    .values({ daemon, ...data })
    .onConflictDoUpdate({ target: accessNodes.daemon, set: data })
    .returning({ expiresAt: sql<string>`expires_at::text` })
  return advertisement?.expiresAt
}

export async function withdrawAccess(db: Database, daemon: string, expiresAt: string) {
  // A successor may already be advertising the same Docker daemon.
  await db.execute(sql`update cloud_access_nodes set expires_at=clock_timestamp()
    where daemon=${daemon} and expires_at=${expiresAt}::timestamptz`)
}

// Placement and worker admission use one lock and the same CPU, memory and disk ledger.
// Files move only after commit. Every new placement gets a fresh, private fencing token.
export async function reserveComputer(db: Database, daemon: string) {
  return db.transaction(async (tx) => {
    await tx.execute(placementLock)
    await tx.execute(sql`with expired as (
      select computer_id from cloud_workstations
      where desired<>'running' and expires_at<=clock_timestamp() for update skip locked
    ) update cloud_workstations w set token=null,daemon=null,epoch=null,expires_at=null,phase='stopped',issue='lease_lost'
     from expired e where w.computer_id=e.computer_id`)
    const [row] = await tx.execute<{
      id: string
      userId: string
      workspaceId: string
      generation: number
      cpu: number
      memoryMiB: number
      diskMiB: number
      idleMinutes: number
    }>(sql`
    with ${accessCapacity}
    select h.computer_id as id,c.user_id as "userId",c.workspace_id as "workspaceId",h.generation,
     h.cpu,h.memory_mib as "memoryMiB",h.disk_mib as "diskMiB",h.idle_minutes as "idleMinutes"
    from cloud_workstations h join cloud_computers c on c.id=h.computer_id
    left join cloud_computer_drives drive on drive.computer_id=h.computer_id
    cross join lateral (
      select n.daemon from live n where n.users_allowed @> jsonb_build_array(c.user_id::text) and ${fits}
      and ((drive.computer_id is null and h.private_drive_id is null) or
        (drive.disk_id=h.private_drive_id and drive.user_id=c.user_id and drive.workspace_id=c.workspace_id
          and drive.daemon=n.daemon and n.drive_budget_mib>0))
      order by (n.daemon=h.daemon) asc,${pressure},n.daemon limit 1
    ) picked
    where h.desired='running' and c.destroyed_at is null and c.workspace_id is not null
      and ${activeComputeOwner(sql`c.user_id`)}
      and (h.token is null or h.expires_at<=clock_timestamp()) and picked.daemon=${daemon}
      and h.next_check<=clock_timestamp()
    order by h.next_check,h.computer_id limit 1 for update of h skip locked`)
    if (!row || !(await lockComputeOwner(tx, row.userId))) return
    const { id, userId, workspaceId, generation, cpu, memoryMiB, diskMiB, idleMinutes } = row
    const lease = randomUUID()
    await tx
      .update(workstations)
      .set({
        daemon,
        token: lease,
        epoch: generation,
        expiresAt: lifetime,
        phase: 'starting',
        issue: null,
        lastActiveAt: sql`clock_timestamp()`,
      })
      .where(eq(workstations.computerId, id))
    return {
      id,
      userId,
      workspaceId,
      generation,
      lease,
      mode: 'files',
      port: null,
      hostingId: null,
      spec: { cpu, memoryMiB, diskMiB, idleMinutes },
    } satisfies AccessGrant
  })
}
export async function computerReady(db: Database, g: AccessGrant) {
  const rows =
    await db.execute(sql`update cloud_workstations set phase='ready',issue=null,last_active_at=clock_timestamp()
 where ${owns(g)} and desired='running' and generation=epoch returning 1`)
  return !!rows.length
}
export async function pulseComputer(db: Database, g: AccessGrant, active: boolean) {
  const [state] = await db.execute<{ drain: boolean }>(sql`
 update cloud_workstations w set expires_at=${lifetime},
 last_active_at=case when ${active} then clock_timestamp() else last_active_at end
 where ${owns(g)}
 returning (desired<>'running' or generation<>epoch) as drain`)
  if (!state) return 'lost'
  if (state.drain) return 'drain'
  if (g.spec?.idleMinutes && !active) {
    const asleep =
      await db.execute(sql`update cloud_workstations set generation=generation+1,desired='sleeping',phase='draining'
     where ${owns(g)} and desired='running' and phase='ready' and idle_minutes>0 and generation=epoch
     and last_active_at<=clock_timestamp()-make_interval(mins=>idle_minutes) returning 1`)
    if (asleep.length) return 'drain'
  }
  return 'live'
}
export async function finishComputer(db: Database, g: AccessGrant, failed = false) {
  await db.execute(sql`update cloud_workstations set daemon=null,token=null,expires_at=null,epoch=null,
  phase=case when desired<>'running' then 'stopped' when ${failed} then 'failed' else 'starting' end,
  issue=case when ${failed} then 'start_failed' else null end,
  next_check=clock_timestamp()+make_interval(secs=>${failed ? 10 : 0})
  where ${owns(g)}`)
}
export async function saveBlocked(db: Database, g: AccessGrant) {
  // Keep the disk attached after a failed final save so the owner can repair the workspace.
  const [row] = await db.execute<{
    generation: number
  }>(sql`update cloud_workstations set epoch=generation,desired='running',phase='ready',
   issue='save_failed', last_active_at=clock_timestamp() where ${owns(g)} and phase='draining' and generation>epoch returning generation`)
  return row?.generation
}
