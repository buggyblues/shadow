import { randomBytes, randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import {
  binding,
  type DriveBinding,
  type DriveUsage,
  driveConfig,
  driveKey,
  mountDrive,
  offlineDrive,
  removeRetiredDisk,
  unwrapDrive,
  wrapDrive,
} from '../../../lib/computer-drive'
import { docker } from '../../../lib/harness-docker'
import { ownsComputer } from './compute-fence'
import type { AccessGrant } from './computer-access.service'
import { driveAllocated, fitsDrive, lockDriveNode } from './computer-drive-plan'

type DriveRow = {
  required: string | null
  disk: string | null
  computer: string | null
  user: string | null
  workspace: string | null
  daemon: string | null
  mib: number | null
  files: number | null
  wrapped: string | null
  checkpoint: number | null
}
const columns = sql`w.private_drive_id as required,d.disk_id as disk,d.computer_id as computer,d.user_id as "user",
  d.workspace_id as workspace,d.daemon,d.capacity_mib as mib,d.max_entries as files,
  d.wrapped_key as wrapped,d.checkpoint::float8 as checkpoint`
type Owner = { id: string; userId: string; workspaceId: string }

export function matchDrive(row: DriveRow | undefined, owner: Owner, daemon: string) {
  if (!row) throw Error('Unavailable workstation')
  if (row.required === null && row.disk === null) return
  const { required, wrapped, checkpoint, ...identity } = row
  const d = binding.parse(identity)
  if (
    required !== d.disk ||
    owner.id !== d.computer ||
    owner.userId !== d.user ||
    owner.workspaceId !== d.workspace ||
    daemon !== d.daemon ||
    !wrapped ||
    checkpoint === null ||
    !Number.isSafeInteger(checkpoint) ||
    checkpoint < 0
  )
    throw Error('Unavailable drive')
  return { d, wrapped, checkpoint }
}

async function localNode(daemon: string) {
  const cfg = await driveConfig()
  if (
    (await docker('info', '--format', '{{.ID}}')) !== daemon ||
    (await docker(
      'image',
      'inspect',
      '--format',
      '{{.Id}} {{index .Config.Labels "shadow.drive"}} {{.Config.User}}',
      cfg.image,
    )) !== [cfg.image, 'v1', cfg.uid + ':' + cfg.gid].join(' ')
  )
    throw Error('Drive image does not match node')
  return cfg
}

// The request is scoped to the one offline workstation and to the daemon
// running this operator command. Never pick or enroll a replacement disk on boot.
export async function manageDrive(
  db: Database,
  admin: { daemon: string; user: string; computer: string },
  command:
    | { op: 'provision'; mib: number; files: number }
    | { op: 'check' | 'stats' | 'backup' | 'verify-backup' | 'recover' },
) {
  const { daemon, user, computer } = admin
  const cfg = await localNode(daemon)
  return db.transaction(async (tx) => {
    if (command.op === 'provision' || command.op === 'verify-backup')
      await lockDriveNode(tx, daemon)
    const [row] = await tx.execute<DriveRow & { owner_workspace: string }>(sql`
      select ${columns}, c.workspace_id as owner_workspace
      from cloud_workstations w join cloud_computers c on c.id=w.computer_id
      left join cloud_computer_drives d on w.computer_id=d.computer_id
      where c.id=${computer} and c.user_id=${user} and c.destroyed_at is null and c.workspace_id is not null
        and c.hosting_id is null and not c.agent_enabled
        and w.phase in ('stopped','failed') and w.desired in ('sleeping','stopped') and w.token is null
      for update of c,w`)
    if (!row) throw Error('Expected an offline workstation')
    const { owner_workspace: workspace, ...previous } = row
    const active = matchDrive(
      previous,
      { id: computer, userId: user, workspaceId: workspace },
      daemon,
    )
    if (active) {
      const { d, wrapped, checkpoint } = active
      if (command.op === 'provision' && (command.mib !== d.mib || command.files !== d.files))
        throw Error('Capacity already set')
      const key = await driveKey((root) => unwrapDrive(root, d, wrapped))
      try {
        const usage = await offlineDrive(
          cfg,
          d,
          checkpoint,
          key,
          command.op === 'provision' ? 'stats' : command.op,
        )
        if (command.op === 'backup' || command.op === 'recover') {
          const saved =
            await tx.execute(sql`update cloud_computer_drives set checkpoint=${usage.seq},logical_bytes=${usage.used},
            physical_bytes=${usage.physical},entries=${usage.entries},synced_at=clock_timestamp()
            where disk_id=${d.disk} and computer_id=${computer} and checkpoint=${checkpoint} returning 1`)
          if (!saved.length) throw Error('Lost offline drive binding')
        }
        return usage
      } finally {
        key.fill(0)
      }
    }
    if (command.op !== 'provision') throw Error('No development drive')
    const d = binding.parse({
      computer,
      user,
      workspace,
      daemon,
      disk: randomUUID(),
      mib: command.mib,
      files: command.files,
    })
    if (!fitsDrive(cfg, d, await driveAllocated(tx, daemon)))
      throw Error('Insufficient drive capacity')
    const [conflict] = await tx.execute(sql`select 1 from cloud_studio_hostings
      where computer_id=${computer} and revoked_at is null and computer_access in ('workspace','desktop')`)
    if (conflict) throw Error('Existing computer grants must be removed by the owner')
    const key = randomBytes(32)
    try {
      const wrapped = await driveKey((root) => wrapDrive(root, d, key))
      const a = await offlineDrive(cfg, d, 0, key, 'init')
      await tx.execute(sql`insert into cloud_computer_drives
        (computer_id,user_id,workspace_id,disk_id,daemon,capacity_mib,max_entries,wrapped_key,checkpoint,logical_bytes,physical_bytes,entries,synced_at)
        values(${computer},${user},${workspace},${d.disk},${daemon},${d.mib},${d.files},${wrapped},${a.seq},${a.used},${a.physical},${a.entries},clock_timestamp())`)
      await tx.execute(
        sql`update cloud_workstations set private_drive_id=${d.disk}, generation=generation+1 where computer_id=${computer}`,
      )
      return a
    } finally {
      key.fill(0)
    }
  })
}

// Offer capacity only from a compatible Linux gateway with a usable key.
// An absent or unhealthy store never advertises temporary storage as durable.
export async function driveOffer(daemon: string) {
  if (!process.env.SHADOW_DRIVE_ROOT) return
  try {
    const { budget, freeMiB } = await localNode(daemon)
    await driveKey(() => undefined)
    return { budget, freeMiB }
  } catch {
    return undefined
  }
}

// Committed retirements are the only source of authority for removal.
// Never enumerate disk directories, take a guessed path, or delete backups.
export async function collectDrive(db: Database, daemon: string, disk?: string) {
  return db.transaction(async (tx) => {
    const [row] = await tx.execute<{ id: string }>(sql`select r.disk_id as id
      from cloud_retired_drives r
      where r.daemon=${daemon}
        ${disk === undefined ? sql`` : sql`and r.disk_id=${disk}`}
        and not exists(select 1 from cloud_computer_drives d where d.disk_id=r.disk_id)
        and not exists(select 1 from cloud_workstations w where w.private_drive_id=r.disk_id)
      order by r.retired_at limit 1 for update of r skip locked`)
    if (!row) return
    const cfg = await localNode(daemon)
    const bytes = await removeRetiredDisk(cfg, row.id)
    await tx.execute(
      sql`delete from cloud_retired_drives where disk_id=${row.id} and daemon=${daemon}`,
    )
    return { bytes }
  })
}

async function initializeReservation(
  db: Database,
  g: AccessGrant,
  daemon: string,
  reservation: string,
  live: () => boolean,
) {
  const cfg = await localNode(daemon)
  return db.transaction(async (tx) => {
    const [row] = await tx.execute<{ mib: number; files: number }>(sql`
      select capacity_mib as mib,max_entries as files from cloud_computer_drives
      where disk_id=${reservation} and computer_id=${g.id} and user_id=${g.userId} and workspace_id=${g.workspaceId}
        and daemon=${daemon} and pending and wrapped_key is null and exists(
          select 1 from cloud_workstations where ${ownsComputer(g)} and generation=epoch and desired='running'
            and daemon=${daemon} and private_drive_id=${reservation}
        ) for update`)
    if (!row || !live() || cfg.freeMiB < 512) throw Error('Lost initial drive lease')
    // Only the empty reservation may be retried. A failed transaction can
    // leave an unreferenced, empty encrypted file but never replaces a disk.
    const d = binding.parse({
      ...row,
      disk: randomUUID(),
      computer: g.id,
      user: g.userId,
      workspace: g.workspaceId,
      daemon,
    })
    const key = randomBytes(32)
    try {
      const wrapped = await driveKey((root) => wrapDrive(root, d, key))
      const a = await offlineDrive(cfg, d, 0, key, 'init')
      const claim = await tx.execute(sql`update cloud_workstations set private_drive_id=${d.disk}
        where ${ownsComputer(g)} and generation=epoch and desired='running'
          and daemon=${daemon} and private_drive_id=${reservation} returning 1`)
      if (!claim.length || !live()) throw Error('Lost initial drive lease')
      const changed =
        await tx.execute(sql`update cloud_computer_drives set disk_id=${d.disk},pending=false,wrapped_key=${wrapped},
        physical_bytes=${a.physical},checkpoint=${a.seq},synced_at=clock_timestamp()
        where computer_id=${g.id} and disk_id=${reservation} and pending returning 1`)
      if (!changed.length) throw Error('Lost drive reservation')
      return { d, wrapped, checkpoint: a.seq }
    } finally {
      key.fill(0)
    }
  })
}

export async function attachDrive(
  db: Database,
  daemon: string,
  g: AccessGrant,
  live: () => boolean,
) {
  if (!g.spec || g.hostingId) throw Error('Missing workstation grant')
  const [row] = await db.execute<
    DriveRow & { logins: boolean; pending: boolean | null }
  >(sql`select ${columns},w.drive_logins as logins,d.pending from
      (select computer_id,private_drive_id,drive_logins from cloud_workstations where ${ownsComputer(g)}
       and daemon=${daemon} and desired='running' and generation=epoch) w
      left join cloud_computer_drives d on d.computer_id=w.computer_id`)
  if (!row) throw Error('Lost drive lease')
  const { logins, pending, ...current } = row
  const found =
    pending && current.required && current.required === current.disk
      ? await initializeReservation(db, g, daemon, current.required, live)
      : matchDrive(current, g, daemon)
  if (!found) return
  const { d, wrapped, checkpoint } = found
  const cfg = await localNode(daemon)
  const key = await driveKey((root) => unwrapDrive(root, d, wrapped))
  const disk = await mountDrive(cfg, d, checkpoint, key, live).finally(() => key.fill(0))
  let next = 0
  async function commit(a: DriveUsage) {
    const saved = await db.execute(sql`update cloud_computer_drives set
      checkpoint=${a.seq},logical_bytes=${a.used},physical_bytes=${a.physical},entries=${a.entries},synced_at=clock_timestamp()
      where disk_id=${d.disk} and computer_id=${g.id} and user_id=${g.userId} and workspace_id=${g.workspaceId}
        and daemon=${daemon} and checkpoint<=${a.seq} and exists(
          select 1 from cloud_workstations where ${ownsComputer(g)} and daemon=${daemon} and private_drive_id=${d.disk}
        ) returning 1`)
    if (!saved.length) throw Error('Drive lease expired')
    next = performance.now() + 15000
  }
  return {
    ...disk,
    logins,
    async save(explicit: boolean) {
      if (!disk.alive()) throw Error('Development drive disconnected')
      if (explicit || performance.now() >= next) await commit(await disk.barrier())
    },
    async close() {
      await commit(await disk.close())
    },
  }
}
export type AttachedDrive = NonNullable<Awaited<ReturnType<typeof attachDrive>>>
