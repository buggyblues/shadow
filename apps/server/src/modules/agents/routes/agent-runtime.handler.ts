import { createHash } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import type { Database } from '../../../db'
import { harnessLeases as leases, agentTurns as turns } from '../../../db/schema'
import {
  agentHarness,
  approved,
  type HarnessRelease,
  harnessCatalog,
} from '../../../lib/harness-contract'
import {
  computerAgentRelease,
  matchesCredential,
  registerRuntime,
  runtimeCredential,
  turnClaim,
  turnEvent,
  turnProof,
} from '../../../lib/project-agent'
import { codeUsers } from '../../../lib/sandbox-contract'

type Grant = {
  id: string
  userId: string
  hostingId: string
  token: string
  owner: string | null
  release: HarnessRelease
  active: boolean
  admitting: boolean
}
type Store = Pick<Database, 'select' | 'update' | 'execute'>
const proof = z.object({ runtimeOwner: z.string().uuid() })
const uuid = z.string().uuid()
const now = sql`clock_timestamp()`
const denied = { error: 'lease_lost' } as const

function payload(row: typeof turns.$inferSelect) {
  return {
    id: row.id,
    clientId: row.clientId,
    conversationId: row.computerId,
    visibilityScope: 'project/' + row.computerId,
    generation: row.generation,
    eventSeq: row.eventSeq,
    bindingRevision: 0,
    text: row.input,
    title: row.input.slice(0, 80),
    selected: 0,
    pageId: 'page-1',
    checkpoints: false,
  }
}

async function claim(tx: Store, g: Grant, claimId: string) {
  const scope = and(eq(turns.computerId, g.id), eq(turns.userId, g.userId))
  const [prior] = await tx
    .select()
    .from(turns)
    .where(and(scope, eq(turns.claimId, claimId)))
  if (prior) return prior.lease === g.token && prior.status === 'running' ? payload(prior) : null
  if (!g.admitting) return null
  // Reclaim only a delivery lost before the first mandatory Ninoid renewal.
  // A started call may have performed external work. Never silently run it twice.
  await tx.execute(sql`update cloud_agent_turns set
   status=case when started_at is null and event_seq=0 and generation<3 then 'queued' else 'interrupted' end,
   updated_at=clock_timestamp()
   where computer_id=${g.id} and status in ('running','saving') and lease is distinct from ${g.token}::uuid`)
  const [row] = await tx.execute<{ id: string }>(sql`
 select id from cloud_agent_turns where computer_id=${g.id} and user_id=${g.userId} and status='queued'
 and not exists(select 1 from cloud_agent_turns where computer_id=${g.id} and status in ('running','saving'))
 order by created_at,id limit 1 for update`)
  if (!row) return null
  const [updated] = await tx
    .update(turns)
    .set({
      status: 'running',
      lease: g.token,
      claimId,
      generation: sql`${turns.generation}+1`,
      updatedAt: now,
    })
    .where(eq(turns.id, row.id))
    .returning()
  if (!updated) throw Error('Claim lost')
  return payload(updated)
}

// This is a machine-only protocol. Never accept session cookies, PATs or a
// caller-supplied hosting id. Lease replacement fences all five write paths.
export function createAgentRuntimeHandler(
  db: Database,
  catalog = harnessCatalog(),
  allowed = new Set(
    codeUsers().filter(
      (id) =>
        codeUsers(process.env.SHADOW_SANDBOX_USERS ?? '').includes(id) &&
        codeUsers(process.env.SHADOW_HARNESS_USERS ?? '').includes(id),
    ),
  ),
) {
  const h = new Hono()
  h.use('*', bodyLimit({ maxSize: 512 * 1024 }))
  const base = '/:project/bot-runtime'
  h.on(
    ['GET', 'POST'],
    [
      base + '/whoami',
      base + '/runtime',
      base + '/runtime/admission',
      base + '/runtime/one-shot',
      base + '/turns/claim',
      base + '/turns/:id/renew',
      base + '/turns/:id/events',
    ],
    async (c) => {
      c.header('Cache-Control', 'no-store')
      const project = c.req.param('project') ?? ''
      const op = c.req.path.split('/').at(-1)
      const auth = c.req.header('Authorization')
      const release = computerAgentRelease(catalog)
      if (!release || !auth?.startsWith('Bearer ') || !uuid.safeParse(project).success)
        return c.json(denied, 401)
      if ((op === 'whoami') !== (c.req.method === 'GET')) return c.json({ error: 'method' }, 405)
      const data = op === 'whoami' ? null : await c.req.json().catch(() => null)
      return db.transaction(async (tx) => {
        const [g] = await tx.execute<Grant>(sql`
    with locked as materialized (select l.expires_at,(u.suspended_at is null and not u.is_bot) as active,c.id,c.user_id as "userId",h.id as "hostingId",l.token,l.runtime_owner as owner,r.release,
    (h.desired='running' and l.workspace_revision=(select max(revision) from sandbox_snapshots
     where user_id=c.user_id and workspace_id=c.workspace_id)) as admitting
    from cloud_computers c join cloud_hostings h on c.hosting_id=h.id and c.user_id=h.user_id
    join users u on u.id=c.user_id
    join cloud_hosting_revisions r on r.hosting_id=h.id and r.revision=h.revision
    join cloud_harness_leases l on l.hosting_id=h.id and h.daemon=l.daemon
    where c.id=${project} and c.agent_enabled and c.destroyed_at is null and h.desired in ('running','draining')
    for share of u for update of l) select * from locked where expires_at>clock_timestamp()`)
        if (
          !g ||
          !allowed.has(g.userId) ||
          release.releaseId !== g.release.releaseId ||
          !approved(catalog, g.release) ||
          !matchesCredential(auth.slice(7), runtimeCredential(g.token, g.id, g.hostingId))
        )
          return c.json(denied, 401)
        // A paused owner cannot start new work. Accept the original proof for
        // a turn which already crossed the first renewal boundary.
        if (!g.active && op !== 'renew' && op !== 'events') return c.json(denied, 403)
        if (op === 'whoami')
          return c.json({
            protocol: 2,
            projectId: g.id,
            botId: g.hostingId,
            acceptsRuntimeOwner: true,
          })
        if (op === 'runtime' || op === 'admission' || op === 'one-shot') {
          const parsed = (op === 'runtime' ? registerRuntime : proof).safeParse(data)
          if (
            !parsed.success ||
            (op === 'runtime' &&
              (!('provider' in parsed.data) ||
                parsed.data.provider !== agentHarness(g.release)?.id))
          )
            return c.json({ error: 'invalid_runtime' }, 400)
          const owner = parsed.data.runtimeOwner
          if (g.owner && g.owner !== owner) return c.json(denied, 409)
          if (op === 'runtime' && !g.owner)
            await tx.update(leases).set({ runtimeOwner: owner }).where(eq(leases.token, g.token))
          return c.json({ ok: true })
        }
        if (!g.owner) return c.json(denied, 409)
        if (op === 'claim') {
          const parsed = turnClaim.safeParse(data)
          if (!parsed.success) return c.json({ error: 'invalid_claim' }, 400)
          if (g.owner !== parsed.data.runtimeOwner) return c.json(denied, 409)
          return c.json({ turn: await claim(tx, g, parsed.data.claimId) })
        }
        const id = c.req.param('id') ?? ''
        const check = turnProof.safeParse(data)
        if (!check.success || !uuid.safeParse(id).success)
          return c.json({ error: 'invalid_turn' }, 400)
        const [turn] = await tx
          .select()
          .from(turns)
          .where(
            and(
              eq(turns.computerId, g.id),
              eq(turns.id, id),
              eq(turns.lease, g.token),
              eq(turns.claimId, check.data.claimId),
              eq(turns.generation, check.data.generation),
            ),
          )
          .for('update')
        if (!turn) return c.json(denied, 409)
        if (!turn.startedAt && !g.active) return c.json(denied, 403)
        if (op === 'renew') {
          if (turn.status !== 'running') return c.json(denied, 409)
          await tx
            .update(turns)
            .set({ startedAt: sql`coalesce(${turns.startedAt},clock_timestamp())`, updatedAt: now })
            .where(eq(turns.id, id))
          return c.json({ ok: true })
        }
        if (!turn.startedAt) return c.json(denied, 409)
        const parsed = turnEvent.safeParse(data)
        if (!parsed.success) return c.json({ error: 'invalid_event' }, 400)
        const event = parsed.data
        const digest = createHash('sha256').update(JSON.stringify(event)).digest('hex')
        if (turn.eventDigest === digest) return c.json({ ok: true })
        if (turn.status !== 'running' || event.eventSeq !== turn.eventSeq + 1)
          return c.json(denied, 409)
        await tx
          .update(turns)
          .set({
            status:
              event.status === 'completed'
                ? 'saving'
                : event.status === 'error'
                  ? 'failed'
                  : event.status,
            reply: event.reply ?? turn.reply,
            activity: event.activity ?? turn.activity,
            eventDigest: digest,
            eventSeq: event.eventSeq,
            updatedAt: now,
          })
          .where(eq(turns.id, id))
        return c.json({ ok: true })
      })
    },
  )
  return h
}
