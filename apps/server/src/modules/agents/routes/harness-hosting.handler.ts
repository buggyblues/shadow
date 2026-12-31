import { createHash } from 'node:crypto'
import { and, desc, eq, lt, sql } from 'drizzle-orm'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import type { Database } from '../../../db'
import {
  cloudComputers,
  hostings as hosts,
  hostingOperations as ops,
  hostingRevisions as versions,
} from '../../../db/schema'
import { resourcePage } from '../../../lib/cloud-pagination'
import {
  agentHarness,
  approved,
  createHosting,
  harnessCatalog,
  hostingAction,
  publishHosting,
  supportedRelease,
} from '../../../lib/harness-contract'
import { authMiddleware } from '../../../middleware/auth.middleware'

// Preserve PostgreSQL's full microsecond precision and break ties by UUID.
const hostingCursor = z
  .string()
  .max(128)
  .regex(/^[a-zA-Z0-9_-]+$/)
  .transform((token) => Buffer.from(token, 'base64url').toString('utf8').split('|'))
  .pipe(z.tuple([z.string().datetime({ precision: 6 }), z.string().uuid()]))

export function hostingView(row: typeof hosts.$inferSelect, now = Date.now()) {
  const {
    id,
    name,
    revision,
    generation,
    desired,
    phase,
    observedRevision,
    observedGeneration,
    heartbeatAt,
    failures,
    createdAt,
  } = row
  const fresh = heartbeatAt !== null && now - heartbeatAt.getTime() < 30000
  const status = phase === 'ready' && !fresh ? 'stale' : phase
  return {
    id,
    name,
    revision,
    generation,
    desired,
    status,
    observedRevision,
    observedGeneration,
    heartbeatAt,
    failures,
    createdAt,
    ready:
      status === 'ready' &&
      desired === 'running' &&
      revision === observedRevision &&
      generation === observedGeneration,
  }
}
const receipt = {
  operationId: ops.id,
  hostingId: ops.hostingId,
  revision: ops.revision,
  generation: ops.generation,
}
export function createHostingHandler(
  db: Database,
  allowed = process.env.SHADOW_HARNESS_USERS ?? '',
  catalog = harnessCatalog(),
) {
  const h = new Hono()
  const users = new Set(allowed.split(',').map((s) => s.trim()))
  h.use('*', authMiddleware)
  h.use('*', async (c, next) => {
    if (c.get('actor').kind !== 'user' || !users.has(c.get('user').userId))
      return c.json({ error: 'hosting_disabled' }, 403)
    c.header('Cache-Control', 'no-store')
    await next()
  })
  h.use('*', bodyLimit({ maxSize: 16384 }))
  h.get('/releases', (c) => c.json([...catalog.values()].filter(supportedRelease)))
  h.get('/', async (c) => {
    const page = resourcePage(c.req.queries(), hostingCursor)
    if (!page) return c.json({ error: 'invalid_request' }, 400)
    const { limit, cursor } = page
    const rows = await db
      .select({
        host: hosts,
        stamp: sql<string>`to_char(${hosts.createdAt} at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      })
      .from(hosts)
      .where(
        and(
          eq(hosts.userId, c.get('user').userId),
          cursor
            ? sql`(${hosts.createdAt},${hosts.id}) < (${cursor[0]}::timestamptz,${cursor[1]}::uuid)`
            : undefined,
        ),
      )
      .orderBy(desc(hosts.createdAt), desc(hosts.id))
      .limit(limit + 1)
    const items = rows.slice(0, limit).map(({ host }) => hostingView(host))
    const last = rows[limit - 1]
    const next =
      rows.length > limit && last
        ? Buffer.from(last.stamp + '|' + last.host.id).toString('base64url')
        : null
    return c.json({ items, next })
  })
  h.use('/:id/*', async (c, next) => {
    if (!z.string().uuid().safeParse(c.req.param('id')).success)
      return c.json({ error: 'not_found' }, 404)
    await next()
  })
  const owned = (id: string, userId: string) => and(eq(hosts.id, id), eq(hosts.userId, userId))
  h.get('/:id', async (c) => {
    const page = resourcePage(
      c.req.queries(),
      z
        .string()
        .regex(/^[1-9]\d{0,9}$/)
        .transform(Number)
        .pipe(z.number().max(2147483647)),
    )
    if (!page) return c.json({ error: 'invalid_request' }, 400)
    const { limit, cursor } = page
    const [host] = await db
      .select()
      .from(hosts)
      .where(owned(c.req.param('id'), c.get('user').userId))
    if (!host) return c.json({ error: 'not_found' }, 404)
    const rows = await db
      .select()
      .from(versions)
      .where(
        and(eq(versions.hostingId, host.id), cursor ? lt(versions.revision, cursor) : undefined),
      )
      .orderBy(desc(versions.revision))
      .limit(limit + 1)
    const revisions = rows.slice(0, limit)
    const next = rows.length > limit ? revisions[limit - 1]!.revision : null
    return c.json({ ...hostingView(host), revisions, next })
  })
  async function mutate(c: Context, kind: 'create' | 'publish' | 'action') {
    const userId = c.get('user').userId
    const requestKey = c.req.header('Idempotency-Key')
    const id = c.req.param('id') ?? ''
    const schema =
      kind === 'create' ? createHosting : kind === 'publish' ? publishHosting : hostingAction
    const parsed = schema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success || !requestKey || !/^[A-Za-z0-9_.:-]{1,128}$/.test(requestKey))
      return c.json({ error: 'invalid_request' }, 400)
    const data = parsed.data
    const digest = createHash('sha256')
      .update(JSON.stringify([kind, id, data]))
      .digest('hex')
    return db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${'hosting:' + userId},0))`,
      )
      const [old] = await tx
        .select({ ...receipt, digest: ops.digest })
        .from(ops)
        .where(and(eq(ops.userId, userId), eq(ops.requestKey, requestKey)))
      if (old) {
        if (old.digest !== digest) return c.json({ error: 'key_conflict' }, 409)
        const { digest: _, ...view } = old
        return c.json(view)
      }
      const release = 'releaseId' in data ? catalog.get(data.releaseId) : undefined
      if ('releaseId' in data && (!release || !approved(catalog, release)))
        return c.json({ error: 'unknown_release' }, 400)
      let hostingId = id
      let revision = 1
      let generation = 1
      if ('name' in data) {
        const [host] = await tx.insert(hosts).values({ userId, name: data.name }).returning()
        hostingId = host!.id
      } else {
        const [host] = await tx.select().from(hosts).where(owned(id, userId)).for('update')
        if (!host) return c.json({ error: 'not_found' }, 404)
        const [studio] = await tx.execute(
          sql`select 1 from cloud_studio_hostings where hosting_id=${id}`,
        )
        if (studio) return c.json({ error: 'project_agent_managed' }, 409)
        const [native] = await tx
          .select({ id: cloudComputers.id })
          .from(cloudComputers)
          .where(and(eq(cloudComputers.hostingId, id), eq(cloudComputers.agentEnabled, true)))
        if (native) return c.json({ error: 'project_agent_managed' }, 409)
        if (host.generation !== data.generation) return c.json({ error: 'stale_generation' }, 409)
        generation = host.generation + 1
        revision = host.revision
        let desired = host.desired
        if ('releaseId' in data) {
          if (!agentHarness(release)) {
            const [managed] = await tx
              .select({ id: cloudComputers.id })
              .from(cloudComputers)
              .where(eq(cloudComputers.hostingId, id))
            if (managed) return c.json({ error: 'incompatible_release' }, 409)
          }
          const [latest] = await tx
            .select()
            .from(versions)
            .where(eq(versions.hostingId, id))
            .orderBy(desc(versions.revision))
            .limit(1)
          revision = latest!.revision + 1
        } else if (data.action === 'rollback') {
          if (data.revision >= revision) return c.json({ error: 'invalid_revision' }, 409)
          revision = data.revision
        } else if (data.action === 'drain') {
          if (desired !== 'running') return c.json({ error: 'not_running' }, 409)
          desired = 'draining'
        } else desired = data.action === 'start' ? 'running' : 'stopped'
        if (!release && (desired === 'running' || revision !== host.revision)) {
          const [target] = await tx
            .select()
            .from(versions)
            .where(and(eq(versions.hostingId, id), eq(versions.revision, revision)))
          if (!target || !approved(catalog, target.release))
            return c.json({ error: 'release_revoked' }, 409)
        }
        await tx
          .update(hosts)
          .set({
            sleeping:
              'action' in data && (data.action === 'start' || data.action === 'stop')
                ? false
                : host.sleeping,
            lastActiveAt: null,
            desired,
            generation,
            revision,
            phase:
              desired === 'running'
                ? 'starting'
                : host.phase === 'stopped' && !host.daemon
                  ? 'stopped'
                  : 'draining',
            failures: 0,
            nextCheck: sql`now()`,
            heartbeatAt: null,
          })
          .where(eq(hosts.id, id))
      }
      if (release) await tx.insert(versions).values({ hostingId, revision, release })
      const [result] = await tx
        .insert(ops)
        .values({ userId, hostingId, digest, requestKey, revision, generation })
        .returning(receipt)
      return c.json(result!, 202)
    })
  }
  h.post('/', (c) => mutate(c, 'create'))
  h.post('/:id/revisions', (c) => mutate(c, 'publish'))
  h.post('/:id/actions', (c) => mutate(c, 'action'))
  return h
}
