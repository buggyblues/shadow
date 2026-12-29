import { lockComputeOwner } from '../../../security/compute-account'
import { createHash } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import type { Database } from '../../../db'
import { sandboxJobs as jobs } from '../../../db/schema'
import { cloudUsers } from '../../../lib/cloud-users'
import {
  canQueueSandbox,
  codeUsers,
  sandboxLimits,
  submitSchema,
} from '../../../lib/sandbox-contract'
import { maxTransfer } from '../../../lib/workspace-limits'
import { authMiddleware } from '../../../middleware/auth.middleware'
import { snapshotRow } from '../../storage/services/sandbox-workspace.service'
import { lockOwner } from '../../storage/services/workspace-quota.service'

const fields = {
  queueUntil: jobs.queueUntil,
  artifactExpiresAt: jobs.artifactExpiresAt,
  workspace: jobs.workspace,
  writeStatus: jobs.writeStatus,
  id: jobs.id,
  status: jobs.status,
  task: jobs.task,
  timeoutSeconds: jobs.timeoutSeconds,
  createdAt: jobs.createdAt,
  startedAt: jobs.startedAt,
  deadlineAt: jobs.deadlineAt,
  completedAt: jobs.completedAt,
  cancelRequestedAt: jobs.cancelRequestedAt,
}

export function createSandboxJobHandler(
  db: Database,
  allowed = process.env.SHADOW_SANDBOX_USERS ?? '',
  programmers = codeUsers(),
) {
  const h = new Hono()
  const users = cloudUsers(allowed)
  h.use('*', authMiddleware)
  h.use('*', async (c, next) => {
    if (c.get('actor').kind !== 'user') return c.json({ error: 'user_required' }, 403)
    c.header('Cache-Control', 'no-store')
    await next()
  })
  h.post('/', bodyLimit({ maxSize: 256 * 1024 }), async (c) => {
    const userId = c.get('user').userId
    if (!users.has(userId)) return c.json({ error: 'sandbox_disabled' }, 403)
    const requestKey = c.req.header('Idempotency-Key')
    const parsed = submitSchema.safeParse(await c.req.json().catch(() => null))
    if (!requestKey || !/^[a-zA-Z0-9._:-]{1,128}$/.test(requestKey) || !parsed.success)
      return c.json({ error: 'invalid_request' }, 400)
    const data = parsed.data
    if (data.task !== 'text-stats' && !programmers.includes(userId))
      return c.json({ error: 'code_disabled' }, 403)
    const workspace = data.task === 'text-stats' ? undefined : data.workspace
    const input =
      data.task === 'text-stats'
        ? data.input
        : JSON.stringify({
            source: data.input,
            files: workspace ? undefined : data.files,
            outputs: data.outputs,
          })
    const digest = createHash('sha256').update(JSON.stringify(parsed.data)).digest('hex')
    const result = await db.transaction(async (tx) => {
      if (!(await lockComputeOwner(tx, userId))) return 'denied' as const
      await lockOwner(tx, userId)
      // Replaying a key must work even after reaching quota or retiring the input revision.
      const [replay] = await tx
        .select({ id: jobs.id })
        .from(jobs)
        .where(and(eq(jobs.userId, userId), eq(jobs.requestKey, requestKey)))
      if (replay) return []
      if (workspace) {
        const base = await snapshotRow(tx, userId, workspace.workspaceId, workspace.revision)
        if (!base) return []
        if (
          base.manifest &&
          base.manifest.entries.reduce((n, e) => n + (e.binary ? e.bytes : 0), 0) > maxTransfer
        )
          return 'too_large' as const
      }
      const [usage] = await tx.execute<{ active: number; reserved: string }>(sql`
        select count(*) filter(where status in ('queued','running'))::int as active,
          coalesce(sum(case when status in ('queued','running') then
            case when task='text-stats' then ${sandboxLimits.statsReserve}::integer else ${sandboxLimits.codeReserve}::integer end
            else artifact_bytes end),0) as reserved
        from cloud_sandbox_jobs where user_id=${userId} and (status in ('queued','running') or artifact_bytes>0)
      `)
      if (!usage || !canQueueSandbox(usage.active, Number(usage.reserved), data.task))
        return 'quota' as const
      return tx
        .insert(jobs)
        .values({
          userId,
          requestKey,
          queueUntil: sql`clock_timestamp()+make_interval(secs => ${sandboxLimits.queueSeconds})`,
          workspace,
          digest,
          input,
          task: data.task,
          timeoutSeconds: data.timeoutSeconds,
        })
        .onConflictDoNothing()
        .returning(fields)
    })
    if (result === 'quota') return c.json({ error: 'sandbox_quota' }, 429)
    if (result === 'denied') return c.json({ error: 'not_found' }, 404)
    if (result === 'too_large') return c.json({ error: 'workspace_too_large' }, 413)
    const [job] = result
    if (job) return c.json(job, 202)
    const [existing] = await db
      .select({ ...fields, digest: jobs.digest })
      .from(jobs)
      .where(and(eq(jobs.userId, userId), eq(jobs.requestKey, requestKey)))
    if (!existing) return c.json({ error: 'not_found' }, 404)
    if (existing.digest !== digest) return c.json({ error: 'key_conflict' }, 409)
    const { digest: _, ...view } = existing
    return c.json(view)
  })
  h.use('/:id/*', async (c, next) => {
    if (!z.string().uuid().safeParse(c.req.param('id')).success)
      return c.json({ error: 'not_found' }, 404)
    await next()
  })
  const owned = (id: string, userId: string) => and(eq(jobs.id, id), eq(jobs.userId, userId))
  h.get('/:id', async (c) => {
    const [job] = await db
      .select(fields)
      .from(jobs)
      .where(owned(c.req.param('id'), c.get('user').userId))
    return job ? c.json(job) : c.json({ error: 'not_found' }, 404)
  })
  const expired = sql<boolean>`${jobs.artifactExpiresAt} <= statement_timestamp()`
  h.get('/:id/logs', async (c) => {
    const [job] = await db
      .select({ result: jobs.artifact, expired })
      .from(jobs)
      .where(owned(c.req.param('id'), c.get('user').userId))
    if (!job) return c.json({ error: 'not_found' }, 404)
    if (job.expired) return c.json({ error: 'artifact_expired' }, 410)
    if (!job.result || !('stdout' in job.result)) return c.json({ error: 'logs_unavailable' }, 409)
    const { stdout, stderr, exitCode, error } = job.result
    return c.json({ stdout, stderr, exitCode, error })
  })
  h.get('/:id/artifact', async (c) => {
    const [job] = await db
      .select({ artifact: jobs.artifact, status: jobs.status, expired })
      .from(jobs)
      .where(owned(c.req.param('id'), c.get('user').userId))
    if (!job) return c.json({ error: 'not_found' }, 404)
    if (job.expired) return c.json({ error: 'artifact_expired' }, 410)
    return job.status === 'succeeded' && job.artifact
      ? c.json('files' in job.artifact ? { files: job.artifact.files } : job.artifact)
      : c.json({ error: 'artifact_unavailable' }, 409)
  })
  h.post('/:id/cancel', async (c) => {
    const where = owned(c.req.param('id'), c.get('user').userId)
    const job = await db.transaction(async (tx) => {
      const [row] = await tx.select(fields).from(jobs).where(where).for('update')
      if (!row || row.cancelRequestedAt || !['queued', 'running'].includes(row.status)) return row
      const now = new Date()
      const [updated] = await tx
        .update(jobs)
        .set(
          row.status === 'queued'
            ? { status: 'cancelled', cancelRequestedAt: now, completedAt: now, input: null }
            : { cancelRequestedAt: now },
        )
        .where(where)
        .returning(fields)
      return updated
    })
    return job ? c.json(job) : c.json({ error: 'not_found' }, 404)
  })
  return h
}
