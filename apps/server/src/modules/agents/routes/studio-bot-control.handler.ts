import { createHash } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import type { Database } from '../../../db'
import {
  hostings as hosts,
  hostingOperations as ops,
  hostingRevisions as versions,
} from '../../../db/schema'
import {
  agentHarness,
  approved,
  generation,
  type HarnessRelease,
  studioProvider,
} from '../../../lib/harness-contract'
import { studioGrant } from '../../../lib/project-agent'
import { type ProjectQuery, withProject } from '../../projects/services/project-services'

const common = { intent: z.string().uuid(), generation }
export const nativeAction = z.discriminatedUnion('action', [
  z.object({ ...common, action: z.literal('drain') }).strict(),
  z.object({ ...common, action: z.literal('start') }).strict(),
  z
    .object({
      ...common,
      action: z.literal('publish'),
      releaseId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/),
    })
    .strict(),
  z.object({ ...common, action: z.literal('rollback'), revision: generation }).strict(),
])

// No client-supplied command, image, model, pricing or credentials. The
// node has already inspected the native binary profile and internal network.
type Placement = {
  id: string
  revision: number
  generation: number
  model: string
  phase: string
  desired: string
  released: boolean
  sleeping: boolean
  authorized: boolean
  release: HarnessRelease
}
async function choices(
  tx: ProjectQuery,
  host: Placement,
  user: string,
  catalog: Map<string, HarnessRelease>,
) {
  const rows = await tx.execute<{ pin: HarnessRelease }>(sql`
   SELECT DISTINCT candidate AS pin FROM cloud_harness_nodes n
   CROSS JOIN LATERAL jsonb_array_elements(jsonb_build_array(n.studio->'release') ||
     COALESCE(n.studio->'rollouts','[]'::jsonb)) candidate
   WHERE n.expires_at>clock_timestamp() AND n.slots>0 AND n.cpu>=1 AND n.memory_mib>=1536
     AND n.disk_mib>=512 AND n.studio->'users' @> jsonb_build_array(${user}::text)
     `)
  return new Map(
    rows.flatMap(({ pin }) =>
      pin && pin.harnessId === host.release.harnessId && approved(catalog, pin) && agentHarness(pin)
        ? [[pin.releaseId, pin] as const]
        : [],
    ),
  )
}

export async function nativeUsage(tx: ProjectQuery, host: string) {
  // Amounts are decimal strings, preserving exact integer millionths across SDKs.
  const [bill] = await tx.execute(sql`
  WITH intervals AS (
    SELECT slot_micros_hour,closed,extract(epoch FROM
      greatest(interval '0',coalesce(closed,least(covered_until,statement_timestamp()))-started)) AS seconds,
      closed IS NULL AND covered_until>statement_timestamp() AS live
    FROM cloud_native_intervals WHERE hosting_id=${host}
  ), slots AS (
    SELECT count(*)::int AS intervals,coalesce(bool_or(live),false) AS active,
      round(coalesce(sum(seconds),0)*1000)::text AS "reservedMs",
      coalesce(sum(ceil(seconds*slot_micros_hour/3600)),0)::text AS "computeMicros"
    FROM intervals
  ), calls AS (
    SELECT count(*) FILTER(WHERE outcome IN ('settled','limited'))::int AS settled,
      count(*) FILTER(WHERE outcome='limited')::int AS limited,
      count(*) FILTER(WHERE outcome='rejected')::int AS rejected,
      count(*) FILTER(WHERE outcome='unknown' OR (outcome='pending' AND started<statement_timestamp()-interval '5 minutes'))::int AS uncertain,
      count(*) FILTER(WHERE outcome='pending' AND started>=statement_timestamp()-interval '5 minutes')::int AS pending,
      coalesce(sum(input_tokens),0)::text AS "inputTokens",coalesce(sum(output_tokens),0)::text AS "outputTokens",
      coalesce(sum(cost_micros),0)::text AS "modelMicros",
      coalesce(sum(coalesce(cost_micros,reserved_micros)) FILTER(WHERE
        outcome<>'rejected' AND started>=date_trunc('month',statement_timestamp(),'UTC')),0)::text AS "monthCommittedMicros",
      coalesce(sum(reserved_micros) FILTER(WHERE outcome IN ('unknown','pending')),0)::text AS "heldMicros"
    FROM cloud_native_requests WHERE hosting_id=${host}
  )
  SELECT slots.*,calls.*,('credit') AS unit,
    p.model_budget_micros::text AS "modelBudgetMicros",
    (greatest(p.input_micros,p.output_micros)::bigint*p.max_tokens)::text as "maxRequestMicros",
    ("computeMicros"::numeric+"modelMicros"::numeric)::text AS "totalMicros"
  FROM slots CROSS JOIN calls
  JOIN cloud_studio_hostings s ON s.hosting_id=${host}
  LEFT JOIN cloud_native_prices p ON p.model=s.model AND p.active`)
  return bill
}

export function studioBotControl(
  db: Database,
  catalog: Map<string, HarnessRelease>,
  allowed: (user: string) => boolean,
) {
  const h = new Hono()
  const path = '/:computerId/studio-bots/:projectId/:botId'
  h.on(['GET', 'POST'], path, async (c) => {
    c.header('Cache-Control', 'private, no-store')
    const session = c.get('platformAccount')
    if (!session || session.userId !== c.get('user').userId)
      return c.json({ error: 'account_required' }, 401)
    const user = session.userId
    if (!allowed(user)) return c.json({ error: 'hosting_disabled' }, 403)
    const computer = c.req.param('computerId'),
      project = c.req.param('projectId'),
      bot = c.req.param('botId')
    const missing = () => c.json({ error: 'not_found' }, 404)
    if (
      !z.string().uuid().safeParse(computer).success ||
      !/^[A-Za-z0-9_-]{1,120}$/.test(project) ||
      !/^agent-[a-f0-9]{32}$/.test(bot)
    )
      return missing()
    const changing = c.req.method === 'POST'
    const data = changing ? nativeAction.safeParse(await c.req.json().catch(() => null)) : undefined
    if (data && !data.success) return c.json({ error: 'invalid_request' }, 400)
    const result = await withProject(db, session, project, async (tx, role) => {
      if (role !== 'owner' && role !== 'editor') return missing()
      if (changing)
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${'hosting:' + user},0))`,
        )
      const grant = await studioGrant(tx)
      if (!grant) return missing()
      const [host] = await tx.execute<Placement>(sql`
       SELECT h.id,h.revision,h.generation,h.desired,h.phase,h.sleeping,s.model,r.release,native_authorized_v1(h.id) AS authorized,
        (h.daemon IS NULL AND NOT EXISTS (SELECT 1 FROM cloud_harness_leases l WHERE l.hosting_id=h.id)) AS released
       FROM cloud_studio_hostings s JOIN cloud_hostings h ON h.id=s.hosting_id AND h.user_id=s.user_id
       JOIN cloud_computers m ON m.id=s.computer_id AND m.user_id=s.user_id
       JOIN cloud_hosting_revisions r ON r.hosting_id=h.id AND r.revision=h.revision
       WHERE s.computer_id=${computer} AND s.user_id=${user} AND s.project_id=${project} AND s.bot_id=${bot}
         AND s.revoked_at IS NULL AND m.destroyed_at IS NULL AND NOT m.agent_enabled AND ${grant}
         ${changing ? sql`FOR UPDATE OF h,s` : sql``}`)
      if (!host) return missing()
      // Preserve a readable record for retired builds. Only the approved
      // catalog and the node preflight may authorize a new placement.
      const provider = host.release.harnessId.replace(/^ninoid-/, '')
      if (!studioProvider(provider)) return missing()
      if (!data) {
        const pins = await choices(tx, host, user, catalog)
        const revisions =
          await tx.execute(sql`select revision,release->>'releaseId' as "releaseId",created_at as "createdAt"
           from cloud_hosting_revisions where hosting_id=${host.id} order by revision desc limit 50`)
        const [live] = await tx.execute<{ status: string }>(
          sql`select status from workload_status_v1 where resource_id=${project} and subject_id=${bot}`,
        )
        return c.json({
          botId: bot,
          provider,
          version: host.release.harnessVersion,
          model: host.model,
          releaseId: host.release.releaseId,
          revision: host.revision,
          generation: host.generation,
          // User intent stays running when the scheduler returns an idle slot.
          desired: host.sleeping ? 'running' : host.desired,
          standby: host.sleeping && host.phase === 'stopped' && host.released,
          phase: host.phase,
          modelAuthorized: host.authorized,
          ready: host.authorized && live?.status === 'ready',
          canStart:
            !host.sleeping &&
            host.authorized &&
            host.released &&
            host.desired === 'stopped' &&
            host.phase === 'stopped',
          releases: [...pins.keys()].sort(),
          revisions,
          usage: await nativeUsage(tx, host.id),
        })
      }
      const action = data.data
      const digest = createHash('sha256')
        .update(JSON.stringify(['native', computer, project, bot, action]))
        .digest('hex')
      const requestKey = 'native.' + action.intent
      const [prior] = await tx
        .select()
        .from(ops)
        .where(and(eq(ops.userId, user), eq(ops.requestKey, requestKey)))
      const receipt = (v: { id: string; generation: number; revision: number }) =>
        c.json({ operationId: v.id, botId: bot, revision: v.revision, generation: v.generation })
      if (prior)
        return prior.digest === digest && prior.hostingId === host.id
          ? receipt(prior)
          : c.json({ error: 'key_conflict' }, 409)
      if (host.generation !== action.generation) return c.json({ error: 'stale_generation' }, 409)
      const next = host.generation + 1
      let revision = host.revision
      if (action.action === 'drain') {
        if (!host.sleeping && host.desired !== 'running')
          return c.json({ error: 'not_running' }, 409)
        const desired = host.released ? 'stopped' : 'draining'
        await tx
          .update(hosts)
          .set({
            desired,
            phase: desired,
            generation: next,
            sleeping: false,
            nextCheck: sql`clock_timestamp()`,
          })
          .where(eq(hosts.id, host.id))
      } else {
        if (!host.authorized) return c.json({ error: 'model_authorization_required' }, 409)
        if (
          host.sleeping ||
          !host.released ||
          host.phase !== 'stopped' ||
          host.desired !== 'stopped'
        )
          return c.json({ error: 'drain_required' }, 409)
        const available = await choices(tx, host, user, catalog)
        let chosen: HarnessRelease | undefined = host.release
        if (action.action === 'publish') {
          chosen = available.get(action.releaseId)
          if (chosen?.imageId === host.release.imageId)
            return c.json({ error: 'same_release' }, 409)
        }
        if (action.action === 'rollback') {
          if (action.revision >= host.revision) return c.json({ error: 'invalid_revision' }, 409)
          const [old] = await tx
            .select()
            .from(versions)
            .where(and(eq(versions.hostingId, host.id), eq(versions.revision, action.revision)))
          chosen = old?.release
          revision = action.revision
        }
        if (!chosen || !approved(available, chosen))
          return c.json({ error: 'release_unavailable' }, 409)
        if (action.action === 'publish') {
          const [last] = await tx.execute<{ revision: number }>(
            sql`SELECT max(revision)+1 AS revision FROM cloud_hosting_revisions WHERE hosting_id=${host.id}`,
          )
          revision = last!.revision
          await tx.insert(versions).values({ hostingId: host.id, revision, release: chosen })
        }
        await tx
          .update(hosts)
          .set({
            revision,
            generation: next,
            desired: 'running',
            phase: 'starting',
            sleeping: false,
            failures: 0,
            heartbeatAt: null,
            observedRevision: null,
            observedGeneration: null,
            nextCheck: sql`clock_timestamp()`,
          })
          .where(eq(hosts.id, host.id))
      }
      const [op] = await tx
        .insert(ops)
        .values({
          userId: user,
          hostingId: host.id,
          requestKey,
          digest,
          revision,
          generation: next,
        })
        .returning()
      return receipt(op!)
    })
    return result ?? missing()
  })
  return h
}
