import { sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import { workspaceBucket } from '../../../lib/workspace-objects'
import { collectWorkspaceStorage } from './workspace-gc.service'

const interval = 3600000

export function workspaceMaintenanceOptions() {
  const mode = process.env.SHADOW_WORKSPACE_MAINTENANCE || 'disabled'
  if (mode === 'disabled') return
  const bucket = workspaceBucket()
  if (
    (mode !== 'dry-run' && mode !== 'apply') ||
    process.env.SHADOW_WORKSPACE_GC === 'true' ||
    !bucket ||
    bucket === process.env.SHADOW_CREATIVE_BUCKET ||
    (mode === 'apply' && process.env.SHADOW_WORKSPACE_GC_BUCKET !== bucket)
  )
    throw Error('Invalid workspace maintenance configuration')
  return { mode, bucket } as const
}

// The coordinator transaction holds only the sweep election lock. Each
// pruning batch and deletion uses its own short transaction and owner lock.
// An aborted run never overwrites the previous successful timestamp.
export async function runWorkspaceMaintenance(db: Database, now = Date.now()) {
  const config = workspaceMaintenanceOptions()
  if (!config) return
  const { bucket, mode } = config
  return db.transaction(async (tx) => {
    const [election] = await tx.execute<{ elected: boolean }>(
      sql`select pg_try_advisory_xact_lock(hashtextextended(${'workspace-maintenance:' + bucket},0)) as elected`,
    )
    if (!election?.elected) return
    const [recent] = await tx.execute(sql`
      select 1 from workspace_gc_status where bucket=${bucket} and mode=${mode}
        and last_attempt_at > ${new Date(now - interval).toISOString()}::timestamptz`)
    if (recent) return
    const result = await collectWorkspaceStorage(db, now, mode === 'dry-run').catch(() => null)
    const outcome = result ? 'ok' : 'failed'
    const revisions = result?.revisions ?? 0
    const objects = result?.objects ?? 0
    await tx.execute(sql`
      insert into workspace_gc_status as s
        (bucket, mode, last_attempt_at, last_success_at, outcome, revisions, objects)
      values (${bucket}, ${mode}, ${new Date(now).toISOString()}::timestamptz,
        case when ${!!result} then clock_timestamp() end, ${outcome}, ${revisions}, ${objects})
      on conflict (bucket,mode) do update set last_attempt_at=excluded.last_attempt_at,
        last_success_at=coalesce(excluded.last_success_at,s.last_success_at),
        outcome=excluded.outcome, revisions=excluded.revisions, objects=excluded.objects`)
    return { mode, outcome, revisions, objects }
  })
}

export function startWorkspaceMaintenance(db: Database) {
  if (!workspaceMaintenanceOptions()) return async () => {}
  let running: Promise<void> | undefined
  function tick() {
    if (running) return
    running = runWorkspaceMaintenance(db)
      .then((report) => {
        if (report?.outcome === 'failed') console.error('Workspace maintenance failed')
        else if (report) console.log('Workspace maintenance', report)
      })
      .catch(() => {
        console.error('Workspace maintenance unavailable')
      })
      .finally(() => {
        running = undefined
      })
  }
  // Polling the durable clock also lets a restarted replica resume the cadence.
  const timer = setInterval(tick, 60000)
  timer.unref()
  tick()
  return async () => {
    clearInterval(timer)
    await running
  }
}
