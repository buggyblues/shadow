import { activeComputeOwner, lockComputeOwner } from '../../../security/compute-account'
import { randomUUID } from 'node:crypto'
import { and, eq, gt, inArray, isNotNull, or, sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import { sandboxJobs as jobs } from '../../../db/schema'
import { sandboxLimits } from '../../../lib/sandbox-contract'
import type { Entry } from '../../../lib/workspace-transfer'

import {
  type ComputeHost,
  placementLock,
  releaseContainer,
  reserveContainer,
} from './compute-capacity'
import {
  prepareSnapshot,
  publishSnapshot,
  readSnapshot,
} from '../../storage/services/sandbox-workspace.service'

type Job = typeof jobs.$inferSelect
type Artifact = NonNullable<Job['artifact']>
export interface SandboxRunner {
  readonly id: string
  readonly host?: ComputeHost
  readonly programmers?: string[]
  run(
    id: string,
    request: {
      task: Job['task']
      input: string
      timeoutMs?: number
      transfer?: { userId: string; entries: Entry[] }
    },
    signal: AbortSignal,
  ): Promise<Artifact>
  remove(id: string): Promise<void>
}

// A claim consumes the source exactly once. Expiry is terminal even if the
// original host is gone. Only that daemon can acknowledge physical cleanup.
export async function reapAbandonedJobs(db: Database) {
  const rows = await db.execute(sql`
    with expired_capacity as (delete from cloud_compute_allocations where expires_at<=statement_timestamp()), stale as (
      select id from cloud_sandbox_jobs
      where status='queued' and (queue_until<=statement_timestamp() or user_id is null)
      order by queue_until limit 100 for update skip locked
    ), expired_queue as (
      update cloud_sandbox_jobs j set status=case when user_id is null then 'cancelled' else 'timed_out' end,
      input=null,completed_at=clock_timestamp()
      from stale where j.id=stale.id
    ), expired as (
      select id from cloud_sandbox_jobs
      where artifact_bytes>0 and artifact_expires_at<=statement_timestamp()
      order by artifact_expires_at limit 50 for update skip locked
    ), discarded as (
      update cloud_sandbox_jobs j set artifact=null,artifact_bytes=0
      from expired where j.id=expired.id
    ), abandoned as (
      select id from cloud_sandbox_jobs
      where status='running' and lease_until <= statement_timestamp()
      order by lease_until limit 100 for update skip locked
    )
    update cloud_sandbox_jobs j set
      status=case when user_id is null or cancel_requested_at is not null then 'cancelled' else 'timed_out' end,
      completed_at=clock_timestamp(),cleanup_requested_at=clock_timestamp(),
      lease=null,lease_until=null,input=null,artifact=null
    from abandoned a where j.id=a.id returning j.id
  `)
  return rows.length
}

async function sweepContainers(db: Database, runner: SandboxRunner) {
  const pending = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(eq(jobs.runner, runner.id), isNotNull(jobs.cleanupRequestedAt)))
    .orderBy(jobs.cleanupRequestedAt)
    .limit(5)
  for (const { id } of pending) {
    try {
      await runner.remove(id)
      if (runner.host)
        await db.execute(
          sql`delete from cloud_compute_allocations where kind='sandbox' and resource_id=${id} and daemon=${runner.host.daemon}`,
        )
      await db.update(jobs).set({ cleanupRequestedAt: null }).where(eq(jobs.id, id))
    } catch {
      // Move a failed cleanup to the back. One bad container must not
      // prevent the worker from processing new jobs or other pending rows.
      await db
        .update(jobs)
        .set({ cleanupRequestedAt: sql`clock_timestamp()` })
        .where(and(eq(jobs.id, id), isNotNull(jobs.cleanupRequestedAt)))
    }
  }
}

export async function claimJob(
  db: Database,
  runner: string,
  programmers: string[] = [],
  host?: ComputeHost,
) {
  return db.transaction(async (tx) => {
    if (host) await tx.execute(placementLock)
    const [row] = await tx
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.status, 'queued'),
          isNotNull(jobs.userId),
          activeComputeOwner(jobs.userId),
          sql`(${jobs.queueUntil} is null or ${jobs.queueUntil}>clock_timestamp())`,
          sql`(select count(*) from cloud_sandbox_jobs busy where busy.user_id=${jobs.userId} and busy.status='running')<${sandboxLimits.runningPerOwner}`,
          or(eq(jobs.task, 'text-stats'), inArray(jobs.userId, programmers)),
        ),
      )
      .orderBy(jobs.createdAt)
      .limit(1)
      .for('update', { skipLocked: true })
    if (!row?.userId || !(await lockComputeOwner(tx, row.userId))) return
    // Serialize only competing claims for the same owner. Re-read under the
    // lock because two SKIP LOCKED transactions can see the same free slot.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${'sandbox-run:' + row.userId},0))`,
    )
    const [running] = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from cloud_sandbox_jobs where user_id=${row.userId} and status='running'
    `)
    if (!running || running.n >= sandboxLimits.runningPerOwner) return
    const lease = randomUUID()
    // If the worker disappears, count the physical guest until its own
    // watchdog + Docker startup allowance, even after losing the DB lease.
    if (
      host &&
      !(await reserveContainer(tx, host, {
        token: lease,
        id: row.id,
        generation: 0,
        kind: 'sandbox',
        seconds: row.timeoutSeconds + 15,
      }))
    )
      return
    const [job] = await tx
      .update(jobs)
      .set({
        runner,
        lease,
        status: 'running',
        input: null,
        startedAt: sql`clock_timestamp()`,
        deadlineAt: sql`clock_timestamp()+make_interval(secs => ${row.timeoutSeconds})`,
        leaseUntil: sql`clock_timestamp()+interval '20 seconds'`,
      })
      .where(
        and(
          eq(jobs.id, row.id),
          sql`(${jobs.queueUntil} is null or ${jobs.queueUntil}>clock_timestamp())`,
        ),
      )
      .returning()
    if (!job) return
    if (!job.deadlineAt) throw new Error('Missing job deadline')
    return {
      id: row.id,
      task: row.task,
      input: row.input,
      workspace: row.workspace,
      userId: row.userId,
      lease,
      deadline: job.deadlineAt,
    }
  })
}

export async function processJob(db: Database, runner: SandboxRunner) {
  const reaped = await reapAbandonedJobs(db)
  await sweepContainers(db, runner)
  const job = await claimJob(db, runner.id, runner.programmers, runner.host)
  if (!job) return reaped > 0
  const owned = and(
    eq(jobs.id, job.id),
    eq(jobs.lease, job.lease),
    eq(jobs.status, 'running'),
    gt(jobs.leaseUntil, sql`clock_timestamp()`),
  )
  const controller = new AbortController()
  const remaining = job.deadline.getTime() - Date.now()
  let expired = remaining <= 0
  const timer = setTimeout(
    () => {
      expired = true
      controller.abort()
    },
    Math.max(0, remaining),
  )
  let lastRenewal = Date.now()
  let checking = false
  const poll = setInterval(async () => {
    if (checking) return
    checking = true
    try {
      const fields = { cancel: jobs.cancelRequestedAt, userId: jobs.userId }
      const renew = Date.now() - lastRenewal >= 4000
      const [row] = renew
        ? await db
            .update(jobs)
            .set({
              leaseUntil: sql`least(clock_timestamp()+interval '20 seconds', deadline_at+interval '60 seconds')`,
            })
            .where(owned)
            .returning(fields)
        : await db.select(fields).from(jobs).where(owned)
      if (renew) lastRenewal = Date.now()
      if (!row?.userId || row.cancel) controller.abort()
    } catch {
      controller.abort()
    } finally {
      checking = false
    }
  }, 500)
  let artifact: Artifact | null = null
  try {
    try {
      if (job.input !== null && job.userId && remaining > 0) {
        let input = job.input
        let transfer: { userId: string; entries: Entry[] } | undefined
        if (job.workspace) {
          const snapshot = await readSnapshot(
            db,
            job.userId,
            job.workspace.workspaceId,
            job.workspace.revision,
          )
          if (!snapshot) throw new Error('Missing snapshot')
          if (snapshot.objects.length) transfer = { userId: job.userId, entries: snapshot.objects }
          input = JSON.stringify({ ...JSON.parse(input), files: snapshot.files })
        }
        controller.signal.throwIfAborted()
        artifact = await runner.run(
          job.id,
          { task: job.task, input, transfer, timeoutMs: job.deadline.getTime() - Date.now() },
          controller.signal,
        )
      }
    } catch {
      // Never persist raw process errors, stderr or user data.
      artifact = null
    } finally {
      expired ||= Date.now() >= job.deadline.getTime()
      clearTimeout(timer)
      // Leave the lease intact on cleanup failure so the next sweep retries.
      await runner.remove(job.id)
      if (runner.host) await releaseContainer(db, job.lease, job.id, 0)
    }
    // Upload before the final transaction. The lease and cancellation checks
    // below fence publication even if storage I/O outlives the worker lease.
    const prepared =
      !expired &&
      !controller.signal.aborted &&
      job.workspace?.writeBack &&
      job.userId &&
      artifact &&
      'files' in artifact &&
      !artifact.error
        ? await prepareSnapshot(db, job.userId, job.workspace, artifact.files)
        : null
    await db.transaction(async (tx) => {
      const [row] = await tx.select().from(jobs).where(owned).for('update')
      if (!row) return
      const status =
        !row.userId || row.cancelRequestedAt
          ? 'cancelled'
          : expired
            ? 'timed_out'
            : !controller.signal.aborted && artifact && !('error' in artifact && artifact.error)
              ? 'succeeded'
              : 'failed'
      const writeStatus =
        status === 'succeeded' && prepared ? await publishSnapshot(tx, prepared) : null
      const output =
        status === 'succeeded' || (status === 'failed' && artifact && 'error' in artifact)
          ? artifact
          : null
      const [completed] = await tx
        .update(jobs)
        .set({
          status,
          writeStatus,
          artifact: output,
          artifactBytes: output ? Buffer.byteLength(JSON.stringify(output)) : 0,
          artifactExpiresAt:
            output && row.queueUntil
              ? sql`clock_timestamp()+make_interval(hours=>${sandboxLimits.retentionHours})`
              : null,
          completedAt: sql`now()`,
          lease: null,
          leaseUntil: null,
        })
        .where(owned)
        .returning({ id: jobs.id })
      if (!completed) throw Error('Sandbox lease expired during publication')
    })
    return true
  } finally {
    clearInterval(poll)
    clearTimeout(timer)
  }
}
