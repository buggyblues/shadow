import { randomUUID } from 'node:crypto'
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import { computerApps as apps } from '../../../db/schema'
import { openEnv } from '../../../lib/application-env'
import { AppProblem } from '../../../lib/computer-apps'
import type { AppRuntime } from './computer-app-runtime'

const now = sql`clock_timestamp()`
const later = sql`clock_timestamp()+interval '400 milliseconds'`
const healthDue = sql`clock_timestamp()+interval '15 seconds'`
const backoff = sql`clock_timestamp()+interval '3 seconds'`

// The same request key and expected Rust version survive a worker crash between
// the remote commit and the local receipt. Only one worker can advance this row.
export async function dispatchApplication(
  db: Database,
  runtime: AppRuntime,
  allowed: (user: string) => boolean,
  id?: string,
) {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(apps)
      .where(
        and(
          id ? eq(apps.id, id) : undefined,
          isNotNull(apps.pending),
          id ? undefined : sql`${apps.checkAt}<=clock_timestamp()`,
        ),
      )
      .orderBy(apps.checkAt, apps.id)
      .limit(1)
      .for('update', { skipLocked: true })
    if (!row?.pending) return false
    const target = and(eq(apps.id, row.id), eq(apps.generation, row.generation))
    const update = (
      changes: Partial<typeof apps.$inferInsert>,
      checkAt: typeof later | null = null,
    ) =>
      tx
        .update(apps)
        .set({ ...changes, updatedAt: now, checkAt })
        .where(target)
    const job = row.pending
    const owner = row.userId
    let version = row.version
    const call = (method: Parameters<AppRuntime['call']>[2], args?: Record<string, unknown>) =>
      runtime.call(owner, row.id, method, args)
    const stop = async () => {
      if (version > 0) await call('stop', { version })
      await update({ phase: 'offline', pending: null, issue: null })
    }
    try {
      if (job.action === 'delete') {
        if (version > 0) await call('delete', { version })
        await tx.delete(apps).where(target)
        return true
      }
      if (job.action === 'stop') {
        await stop()
        return true
      }
      if (!('release' in job)) return false
      if (!allowed(owner)) {
        // A previous controller may have committed before a local crash.
        const remote = await call('get').catch((e) => {
          if (e instanceof AppProblem && e.code === 'not_found') return null
          throw e
        })
        version = remote?.version ?? 0
        if (version > 0) await call('stop', { version })
        await update({
          phase: 'offline',
          version,
          pending: null,
          issue: 'publishing_disabled',
          accessEpoch: row.accessEpoch + 1,
        })
        return true
      }
      const release = job.release
      if (version < release.version) {
        if (job.serving) {
          // One surge slot per owner. A controller retry for a committed candidate
          // stays ahead of the next replacement, even across worker restarts.
          const [lock] = await tx.execute(
            sql`select pg_try_advisory_xact_lock(hashtextextended(${'app-surge:' + owner},0)) as acquired`,
          )
          const [other] = lock?.acquired
            ? await tx.execute(sql`select 1 from cloud_computer_apps
          where user_id=${owner}::uuid and id<>${row.id}::uuid and phase='publishing' and pending->>'serving'='true'
          and (version=(pending->'release'->>'version')::integer or
               (pending->'release'->>'createdAt',id)<(${release.createdAt},${row.id}::uuid)) limit 1`)
            : [true]
          if (other) {
            await update({}, later)
            return true
          }
        }
        const environment = openEnv(row.id, job.environment)
        const params = {
          key: job.key,
          version,
          ...(Object.keys(environment).length ? { environment } : {}),
        }
        const receipt =
          job.action === 'publish'
            ? await call('deploy', { ...params, entry: release.entry, files: job.files })
            : await call('rollback', { ...params, target: release.from })
        if (receipt.version !== release.version) throw new AppProblem('receipt_uncertain', 503)
        version = release.version
      }
      const live = await call('get')
      if (live.version !== release.version) throw new AppProblem('receipt_uncertain', 503)
      if (live.ready && live.active?.version === version) {
        const history = (row.active ? [row.active, ...row.history] : row.history).slice(0, 4)
        await update(
          {
            version,
            phase: 'online',
            active: release,
            environment: job.environment,
            history,
            pending: null,
            issue: null,
          },
          healthDue,
        )
      } else if (live.latest?.state === 'failed' || live.latest?.state === 'stopped') {
        const serving = !!row.active && row.active.version === live.active?.version
        await update({
          version,
          phase: serving ? 'online' : row.active ? 'offline' : 'failed',
          issue: live.latest.issue ?? 'probe_failed',
          pending: null,
        })
      } else {
        // The Rust controller now has the immutable bundle. Drop our temporary copy.
        const { files: _, ...intent } = job
        await update({ version, pending: intent, issue: null }, later)
      }
    } catch (e) {
      const issue = e instanceof AppProblem ? e.code : 'runtime_unavailable'
      if (
        'release' in job &&
        job.serving &&
        version < job.release.version &&
        ['quota', 'project_quota'].includes(issue) &&
        Date.now() - (job.capacitySince ?? Date.now()) < 24000
      ) {
        // A superseded app drains for 12s. Count time spent at the front of
        // the queue, never charge that time to a different app behind it.
        await update(
          { version, pending: { ...job, capacitySince: job.capacitySince ?? Date.now() } },
          later,
        )
      } else if (
        'release' in job &&
        version < job.release.version &&
        [
          'no_eligible_node',
          'runtime_denied',
          'invalid_environment',
          'invalid_release',
          'invalid_resources',
          'invalid_source',
          'not_recoverable',
          'profile_mismatch',
          'payload_too_large',
          'release_too_large',
          'quota',
          'project_quota',
          'project_budget',
          'budget',
        ].includes(issue)
      ) {
        await update({
          version,
          phase: job.serving ? 'online' : row.active ? 'offline' : 'failed',
          issue,
          pending: null,
        })
      } else {
        // Never report success or discard a command on a timeout or unknown receipt.
        await update({ issue, version }, backoff)
      }
    }
    return true
  })
}

// Claim a small batch without holding row locks across a network request.
// A concurrent owner action always wins. A failed rollout can still have a
// healthy older version, so a failed latest release alone is insufficient.
export async function reconcileOnlineApps(db: Database, runtime: AppRuntime) {
  const due = await db.transaction(async (tx) => {
    const selected = await tx
      .select({ id: apps.id })
      .from(apps)
      .where(
        and(
          eq(apps.phase, 'online'),
          sql`(${apps.checkAt} is null or ${apps.checkAt}<=clock_timestamp())`,
        ),
      )
      .orderBy(sql`${apps.checkAt} nulls first`, apps.id)
      .limit(4)
      .for('update', { skipLocked: true })
    if (!selected.length) return []
    return tx
      .update(apps)
      .set({ checkAt: healthDue })
      .where(
        inArray(
          apps.id,
          selected.map((x) => x.id),
        ),
      )
      .returning({
        id: apps.id,
        userId: apps.userId,
        generation: apps.generation,
        version: apps.version,
        issue: apps.issue,
        active: apps.active,
      })
  })
  await Promise.all(
    due.map(async (row) => {
      const remote = await runtime.call(row.userId, row.id, 'get').catch(() => null)
      if (!remote || remote.version !== row.version) return
      const terminal = !remote.active && ['stopped', 'failed'].includes(remote.latest?.state ?? '')
      const healthy = remote.ready && remote.active?.version === row.active?.version
      if (!terminal && ((healthy && row.issue !== 'not_ready') || (!healthy && row.issue))) return
      const changes = terminal
        ? {
            phase: 'offline' as const,
            checkAt: null,
            issue: remote.latest?.issue || 'probe_failed',
            generation: row.generation + 1,
            accessEpoch: sql`${apps.accessEpoch}+1`,
          }
        : { issue: healthy ? null : 'not_ready' }
      await db
        .update(apps)
        .set({ ...changes, updatedAt: now })
        .where(
          and(
            eq(apps.id, row.id),
            eq(apps.phase, 'online'),
            eq(apps.generation, row.generation),
            eq(apps.version, row.version),
          ),
        )
    }),
  )
}

export function startAppDispatcher(
  db: Database,
  runtime: AppRuntime,
  allowed: (owner: string) => boolean,
) {
  let running: Promise<void> | undefined
  let nextMaintenance = 0
  let nextHealth = 0
  let health: Promise<void> | undefined
  async function work() {
    if (Date.now() >= nextMaintenance) {
      nextMaintenance = Date.now() + 15000
      await db.execute(sql`delete from cloud_app_visits where expires_at<=clock_timestamp()`)
      const liveOwners = await db
        .selectDistinct({ owner: apps.userId })
        .from(apps)
        .where(eq(apps.phase, 'online'))
      for (const { owner } of liveOwners) {
        if (!allowed(owner))
          await db
            .update(apps)
            .set({
              phase: 'stopping',
              pending: { key: randomUUID(), action: 'stop' },
              generation: sql`${apps.generation}+1`,
              accessEpoch: sql`${apps.accessEpoch}+1`,
              checkAt: now,
            })
            .where(and(eq(apps.userId, owner), eq(apps.phase, 'online')))
      }
    }
    if (!health && Date.now() >= nextHealth) {
      nextHealth = Date.now() + 1000
      health = reconcileOnlineApps(db, runtime)
        .catch(() => console.error('Application health unavailable'))
        .finally(() => {
          health = undefined
        })
    }
    const [pending] = await db.execute(
      sql`select 1 from cloud_computer_apps where pending is not null and check_at<=clock_timestamp() limit 1`,
    )
    if (pending)
      await Promise.allSettled(
        Array.from({ length: 4 }, () => dispatchApplication(db, runtime, allowed)),
      )
  }
  const tick = () => {
    if (!running)
      running = work()
        .catch(() => console.error('Application dispatch unavailable'))
        .finally(() => {
          running = undefined
        })
  }
  const timer = setInterval(tick, 350)
  timer.unref()
  tick()
  return async () => {
    clearInterval(timer)
    await running
    await health
  }
}
