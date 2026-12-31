import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import { computerDrives } from '../../../db/schema'
import type { DriveBinding, DriveConfig } from '../../../lib/computer-drive'
import type { RuntimeSpec } from '../../../lib/computer-runtime'

type Ledger = Pick<Database, 'execute'>
type Offer = Pick<DriveConfig, 'budget' | 'freeMiB'>
export function fitsDrive(cfg: Offer, d: Pick<DriveBinding, 'mib'>, allocated: number) {
  // Budget the encrypted DB (1.5 * capacity + 64 MiB), a WAL of that
  // size including frame headers, and metadata. Match the sum below.
  // Free space alone counts sleeping, almost-empty disks as unused.
  const total = allocated + Math.ceil((d.mib * 304) / 100) + 192
  return (
    Number.isSafeInteger(allocated) &&
    allocated >= 0 &&
    total <= cfg.budget &&
    cfg.freeMiB >= total + 512
  )
}
export async function driveAllocated(tx: Ledger, daemon: string) {
  const [row] = await tx.execute<{ total: number }>(sql`select
      coalesce(sum(ceil(capacity_mib*3.04)+192),0)::float8 as total
      from cloud_computer_drives where daemon=${daemon}`)
  if (!row) throw Error('Missing drive ledger')
  return row.total
}
export async function lockDriveNode(tx: Ledger, daemon: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('drive:'||${daemon},0))`)
}
type Reserved = { disk: string; daemon: string; mib: number; files: number }
type Plan = Reserved | { error: 'drive_limit' | 'drive_unavailable' | 'hosting_in_use' } | null

// The account process has neither a node key nor access to Docker. The
// reservation commits with the workstation. Even a pending drive pins the
// computer and precludes workspace/desktop grants to Bots.
export async function planDrive(
  tx: Ledger,
  user: string,
  spec: RuntimeSpec,
  routes: ReadonlyMap<string, string>,
  existing?: string,
): Promise<Plan> {
  const [plan] = await tx.execute<{ mib: number; files: number; limit: number }>(sql`
    select capacity_mib as mib,max_entries as files,max_drives as "limit" from cloud_drive_plans where user_id=${user} for update`)
  if (!plan) return null
  const [owner] = await tx.execute<{ used: number }>(
    sql`select count(*)::integer as used from cloud_computer_drives where user_id=${user}`,
  )
  if (!owner || owner.used >= plan.limit) return { error: 'drive_limit' }
  if (existing) {
    const [conflict] =
      await tx.execute(sql`select 1 from cloud_studio_hostings where computer_id=${existing}
      and revoked_at is null and computer_access in ('workspace','desktop')`)
    if (conflict) return { error: 'hosting_in_use' }
  }
  // Lock in deterministic order so parallel allocations by different
  // owners cannot double spend capacity. Re-read after acquiring each lock.
  const available = sql`users_allowed @> jsonb_build_array(${user}::text)
      and slots>0 and cpu>=${spec.cpu} and memory_mib>=${spec.memoryMiB} and disk_mib>=${spec.diskMiB}
      and expires_at>clock_timestamp() and drive_budget_mib>0 and drive_free_mib>0`
  const candidates = await tx.execute<{ daemon: string }>(
    sql`select daemon from cloud_access_nodes where ${available} order by daemon`,
  )
  for (const { daemon } of candidates) {
    if (!routes.has(daemon)) continue
    await lockDriveNode(tx, daemon)
    const [cfg] =
      await tx.execute<Offer>(sql`select drive_budget_mib::float8 as budget,drive_free_mib::float8 as "freeMiB"
      from cloud_access_nodes where daemon=${daemon} and ${available}`)
    if (cfg && fitsDrive(cfg, plan, await driveAllocated(tx, daemon)))
      return { disk: randomUUID(), daemon, mib: plan.mib, files: plan.files }
  }
  return { error: 'drive_unavailable' }
}

export async function reserveDrive(
  tx: Pick<Database, 'insert'>,
  plan: Reserved,
  computerId: string,
  userId: string,
  workspaceId: string,
) {
  await tx.insert(computerDrives).values({
    computerId,
    userId,
    workspaceId,
    diskId: plan.disk,
    daemon: plan.daemon,
    capacityMiB: plan.mib,
    maxEntries: plan.files,
    pending: true,
  })
}
