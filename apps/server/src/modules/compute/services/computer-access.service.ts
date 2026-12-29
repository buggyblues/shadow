import { createHash, randomBytes } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { WebSocket } from 'ws'
import { z } from 'zod'
import type { Database } from '../../../db'
import type { RuntimeSpec } from '../../../lib/computer-runtime'
import { activeComputeOwner, lockComputeOwner } from '../../../security/compute-account'
import { accessCapacity } from './compute-capacity'
import { ownsComputer, workstationFreshUntil } from './compute-fence'

export const workspaceToolOps = ['list', 'read', 'write', 'mkdir'] as const
export const desktopToolOps = [
  'browser',
  'page',
  'screenshot',
  'click',
  'move',
  'drag',
  'scroll',
  'key',
  'type',
] as const
export const computerToolOps = [...workspaceToolOps, ...desktopToolOps] as const
export type ComputerAccessMode = 'isolated' | 'workspace' | 'desktop'
export type ComputerToolOp = (typeof computerToolOps)[number]

const turnProofFields = {
  turnId: z.string().uuid(),
  claimId: z.string().uuid(),
  generation: z.number().int().positive(),
}
const position = { x: z.number().int().min(0).max(1279), y: z.number().int().min(0).max(799) }
const page = z
  .object({
    op: z.literal('page'),
    action: z.enum(['tabs', 'inspect', 'activate', 'focus']),
    tab: z
      .string()
      .regex(/^[A-F0-9]{32}$/)
      .optional(),
    node: z.number().int().positive().optional(),
  })
  .strict()
function validPage(input: z.infer<typeof page>) {
  return (
    (input.action === 'tabs') === (input.tab === undefined) &&
    (input.action === 'focus') === (input.node !== undefined)
  )
}
const move = z.object({ op: z.literal('move'), ...position }).strict()
const drag = z
  .object({ op: z.literal('drag'), ...position, toX: position.x, toY: position.y })
  .strict()
const scroll = z
  .object({
    op: z.literal('scroll'),
    ...position,
    steps: z
      .number()
      .int()
      .min(-12)
      .max(12)
      .refine((n) => n !== 0),
  })
  .strict()
export const computerToolPayload = z
  .discriminatedUnion('op', [
    page,
    move,
    drag,
    scroll,
    z.object({ op: z.literal('list'), path: z.string().max(512) }).strict(),
    z.object({ op: z.literal('read'), path: z.string().min(1).max(512) }).strict(),
    z
      .object({
        op: z.literal('write'),
        path: z.string().min(1).max(512),
        data: z.string().max(1400000),
        expectedSha256: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .optional(),
      })
      .strict(),
    z.object({ op: z.literal('mkdir'), path: z.string().min(1).max(512) }).strict(),
    z.object({ op: z.literal('browser'), target: z.string().max(2048) }).strict(),
    z.object({ op: z.literal('screenshot') }).strict(),
    z
      .object({
        op: z.literal('click'),
        count: z.number().int().min(1).max(2).optional(),
        x: z.number().int().min(0).max(1279),
        y: z.number().int().min(0).max(799),
        button: z.enum(['left', 'middle', 'right']).optional(),
      })
      .strict(),
    z
      .object({
        op: z.literal('key'),
        keys: z.array(z.string().min(1).max(32)).min(1).max(4),
      })
      .strict(),
    z.object({ op: z.literal('type'), text: z.string().min(1).max(512) }).strict(),
  ])
  .refine((input) => input.op !== 'page' || validPage(input))
export type ComputerToolPayload = z.infer<typeof computerToolPayload>

export const botToolRequest = z
  .discriminatedUnion('op', [
    page.extend(turnProofFields),
    move.extend(turnProofFields),
    drag.extend(turnProofFields),
    scroll.extend(turnProofFields),
    z.object({ op: z.literal('authorize'), ...turnProofFields }).strict(),
    z.object({ op: z.literal('list'), path: z.string().max(512), ...turnProofFields }).strict(),
    z
      .object({ op: z.literal('read'), path: z.string().min(1).max(512), ...turnProofFields })
      .strict(),
    z
      .object({
        op: z.literal('write'),
        path: z.string().min(1).max(512),
        data: z.string().max(1400000),
        expectedSha256: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .optional(),
        ...turnProofFields,
      })
      .strict(),
    z
      .object({ op: z.literal('mkdir'), path: z.string().min(1).max(512), ...turnProofFields })
      .strict(),
    z
      .object({ op: z.literal('browser'), target: z.string().max(2048), ...turnProofFields })
      .strict(),
    z.object({ op: z.literal('screenshot'), ...turnProofFields }).strict(),
    z
      .object({
        op: z.literal('click'),
        count: z.number().int().min(1).max(2).optional(),
        x: z.number().int().min(0).max(1279),
        y: z.number().int().min(0).max(799),
        button: z.enum(['left', 'middle', 'right']).optional(),
        ...turnProofFields,
      })
      .strict(),
    z
      .object({
        op: z.literal('key'),
        keys: z.array(z.string().min(1).max(32)).min(1).max(4),
        ...turnProofFields,
      })
      .strict(),
    z
      .object({ op: z.literal('type'), text: z.string().min(1).max(512), ...turnProofFields })
      .strict(),
  ])
  .refine((input) => input.op !== 'page' || validPage(input))
export type BotToolRequest = z.infer<typeof botToolRequest>

export const gatewayToolEnvelope = z
  .object({
    computerId: z.string().uuid(),
    token: z.string().regex(/^[0-9a-f]{64}$/),
    ...turnProofFields,
    request: computerToolPayload,
  })
  .strict()
export type GatewayToolEnvelope = z.infer<typeof gatewayToolEnvelope>

const workspaceOpSet = new Set<string>(workspaceToolOps)
const desktopOpSet = new Set<string>(desktopToolOps)

export function isDesktopToolOp(op: ComputerToolOp) {
  return desktopOpSet.has(op)
}

export function toolAllowedForAccess(op: ComputerToolOp, access: ComputerAccessMode) {
  if (access === 'isolated') return false
  if (access === 'workspace') return workspaceOpSet.has(op)
  return workspaceOpSet.has(op) || desktopOpSet.has(op)
}

export type BotToolAuthorization = {
  hostingId: string
  userId: string
  computerId: string
  workspaceId: string
  projectId: string
  botId: string
  computerAccess: ComputerAccessMode
  ownerPrivateTurn: boolean
}

export const accessRequest = z.union([
  z.object({ mode: z.enum(['terminal', 'files', 'desktop']) }).strict(),
  z
    .object({
      mode: z.enum(['port', 'preview']),
      port: z
        .number()
        .int()
        .min(1024)
        .max(65535)
        .refine((p) => p !== 5900),
    })
    .strict(),
])
type Request = z.infer<typeof accessRequest>
export type AccessGrant = {
  // Interactive claims retain the DB timestamp (including microseconds).
  // A node's own grant only controls the machine lease.
  ownerEpoch?: string | null
  id: string
  userId: string
  workspaceId: string
  hostingId: string | null
  spec: RuntimeSpec
  lease: string
  generation: number
  mode: Request['mode']
  port: number | null
}
const digest = (ticket: string) => createHash('sha256').update(ticket).digest('hex')

export function accessRoutes(value = process.env.SHADOW_ACCESS_ROUTES ?? '{}') {
  const routes = new Map<string, string>()
  for (const [daemon, raw] of Object.entries(
    z.record(z.string(), z.string()).parse(JSON.parse(value)),
  )) {
    const url = new URL(raw)
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/access' ||
      !(
        url.protocol === 'wss:' ||
        (url.protocol === 'ws:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
      )
    )
      throw Error('Invalid access route')
    routes.set(daemon, url.href)
  }
  return routes
}

const machineReady = sql`c.destroyed_at is null and w.desired='running' and w.phase='ready'
 and w.epoch=w.generation and w.expires_at>${workstationFreshUntil}`
export async function issueAccess(
  db: Database,
  userId: string,
  id: string,
  input: Request,
  routes: Map<string, string>,
) {
  return db.transaction(async (tx) => {
    if (!(await lockComputeOwner(tx, userId))) return
    const [row] = await tx.execute<{ daemon: string; token: string; generation: number }>(sql`
 select w.daemon,w.token,w.generation from cloud_computers c
 join cloud_workstations w on w.computer_id=c.id
 where c.id=${id} and c.user_id=${userId} and ${machineReady} for update of c`)
    if (!row) return
    const url = routes.get(row.daemon)
    if (!url) return
    await tx.execute(sql`delete from cloud_access_tickets where expires_at<=clock_timestamp()`)
    const ticket = randomBytes(32).toString('hex')
    const [receipt] = await tx.execute<{
      expiresAt: string
    }>(sql`insert into cloud_access_tickets(digest,user_id,computer_id,lease_token,generation,mode,port,expires_at)
 select ${digest(ticket)},${userId},${id},${row.token},${row.generation},${input.mode},${'port' in input ? input.port : null},clock_timestamp()+interval '30 seconds'
 where (select count(*) from cloud_access_tickets where computer_id=${id})<32 returning expires_at as "expiresAt"`)
    return receipt ? { url, protocol: 'shadow.' + ticket, expiresAt: receipt.expiresAt } : undefined
  })
}
export async function consumeAccess(db: Database, daemon: string, protocol: string) {
  if (!/^shadow\.[a-f0-9]{64}$/.test(protocol)) return
  const hash = digest(protocol.slice(7))
  // A ticket is single use. Do not queue behind a different consumer and
  // then use the pre-wait time to authorize an expired ticket.
  const claim = sql`t.digest=${hash} and exists (
    select 1 from cloud_access_tickets where digest=${hash} for update skip locked
  )`
  const [machine] = await db.execute<AccessGrant>(sql`
 delete from cloud_access_tickets t using users u,cloud_computers c,cloud_workstations w
 where u.id=t.user_id and u.suspended_at is null and not u.is_bot and ${claim} and t.expires_at>clock_timestamp()
 and t.computer_id=c.id and c.user_id=t.user_id and w.computer_id=c.id and t.generation=w.generation
 and w.token=t.lease_token and w.daemon=${daemon} and ${machineReady}
 returning u.delegations_revoked_at::text as "ownerEpoch",c.id,c.user_id as "userId",c.workspace_id as "workspaceId",null as "hostingId",w.token as lease,t.generation,t.mode,t.port,
 json_build_object('cpu',w.cpu,'memoryMiB',w.memory_mib,'diskMiB',w.disk_mib,'idleMinutes',w.idle_minutes) as spec`)
  return machine
}
// Validate once per workstation heartbeat for every attached interactive client.
export async function accessOwner(db: Database, userId: string) {
  const [owner] = await db.execute<{
    epoch: string | null
  }>(sql`select delegations_revoked_at::text as epoch from users
 where id=${userId} and suspended_at is null and not is_bot`)
  return owner
}

export async function validAccess(db: Database, daemon: string, g: AccessGrant, active = false) {
  const liveOwner = activeComputeOwner(g.userId, g.ownerEpoch)
  if (g.hostingId || !g.spec) return false
  const rows = active
    ? await db.execute(sql`update cloud_workstations set last_active_at=clock_timestamp()
        where ${liveOwner} and ${ownsComputer(g)} and daemon=${daemon} and desired='running' and phase='ready'
          and generation=epoch and expires_at>${workstationFreshUntil} returning 1`)
    : await db.execute(sql`select 1 from cloud_computers c join cloud_workstations w on w.computer_id=c.id
        where ${liveOwner} and c.id=${g.id} and c.user_id=${g.userId} and c.workspace_id=${g.workspaceId}
          and w.daemon=${daemon} and w.generation=${g.generation}
          and w.token=${g.lease} and ${machineReady}`)
  return !!rows.length
}

// Authoritatively verify the Bot's live Studio lease, computerAccess grant,
// project write permission, Bot registration and owner-only private chat turn.
// Never trust caller-asserted access scopes or owner IDs.
export async function authorizeBotTool(
  db: Database,
  computerId: string,
  bearer: string,
  turn: { turnId: string; claimId: string; generation: number },
): Promise<BotToolAuthorization | null> {
  if (!/^[0-9a-f]{64}$/.test(bearer)) return null
  const [tables] = await db.execute<{ ok: boolean }>(sql`
    select to_regclass(format('%I.studio_service_access_v1', current_schema())) is not null
       and to_regclass(format('%I.application_subjects_v1', current_schema())) is not null
       and to_regclass(format('%I.application_native_access_v1', current_schema())) is not null
       and to_regclass(format('%I.application_private_claims_v1', current_schema())) is not null as ok`)
  if (!tables?.ok) return null
  const tokenHash = digest(bearer)
  const rows = await db.execute<BotToolAuthorization>(sql`
    select s.hosting_id as "hostingId",
           s.user_id as "userId",
           s.computer_id as "computerId",
           c.workspace_id as "workspaceId",
           s.project_id as "projectId",
           s.bot_id as "botId",
           s.computer_access as "computerAccess",
           exists (
             select 1 from application_private_claims_v1 t
             where t.operation_id = ${turn.turnId}
               and t.resource_id = s.project_id
               and t.subject_id = s.bot_id
               and t.actor_id = s.user_id::text
               and t.claim_id = ${turn.claimId}
               and t.generation = ${turn.generation}
           ) as "ownerPrivateTurn"
    from cloud_studio_hostings s
    join cloud_computers c on c.id = s.computer_id and c.user_id = s.user_id
    join cloud_hostings h on h.id = s.hosting_id and h.user_id = s.user_id
    join cloud_hosting_revisions r on r.hosting_id = h.id and r.revision = h.revision
    join cloud_harness_leases l on l.hosting_id = h.id and l.daemon = h.daemon
    join cloud_harness_nodes n on n.daemon = l.daemon
    join studio_service_access_v1 p on p.project_key = s.project_id and p.actor_id = s.user_id::text
    join application_subjects_v1 a on a.resource_id = s.project_id and a.subject_id = s.bot_id
    join application_native_access_v1 m on m.resource_id=s.project_id and m.subject_id=s.bot_id
       and m.actor_id=s.user_id::text and m.model=s.model
    where s.computer_id = ${computerId} and ${activeComputeOwner(sql`s.user_id`)}
      and not exists(select from cloud_workstations w where w.computer_id=s.computer_id
        and (w.retain_home is true or w.home_checkpoint is not null or w.private_drive_id is not null))
      and s.revoked_at is null
      and c.destroyed_at is null
      and not c.agent_enabled
      and c.workspace_id is not null
      and h.desired in ('running', 'draining')
      and l.studio_credential_hash = ${tokenHash}
      and l.expires_at > clock_timestamp()
      and n.expires_at > clock_timestamp()
      and n.slots > 0
      and n.cpu >= h.cpu
      and n.memory_mib >= h.memory_mib
      and n.disk_mib >= h.disk_mib
      and n.studio->'users' @> jsonb_build_array(s.user_id::text)
      and n.studio->>'model' = s.model
      and (n.studio->'release' = r.release or n.studio->'rollouts' @> jsonb_build_array(r.release))
      and n.offers->>(h.id::text||':'||h.user_id::text||':'||(r.release->>'releaseId')||':'||(r.release->>'imageId')) = l.identity
      and p.role in ('owner', 'editor')
      and a.actor_id = s.user_id::text
    limit 2`)
  return rows.length === 1 ? rows[0]! : null
}

type WorkstationRouteResult =
  | { status: 'ready'; url: string; daemon: string }
  | { status: 'starting' }
  | { status: 'unavailable' }

export async function resolveWorkstationRoute(
  db: Database,
  computerId: string,
  userId: string,
  routes: Map<string, string>,
): Promise<WorkstationRouteResult> {
  return db.transaction(async (tx) => {
    if (!(await lockComputeOwner(tx, userId))) return { status: 'unavailable' }
    const [row] = await tx.execute<{
      daemon: string | null
      token: string | null
      desired: string
      phase: string
      ready: boolean
      canWake: boolean
    }>(sql`
      with ${accessCapacity}
      select w.daemon,
             w.token,
             w.desired,
             w.phase,
             (${machineReady}) as ready,
             (w.token is null and w.phase='stopped' and w.desired in ('stopped','sleeping')
              and exists (
                select 1 from live n
                where n.users_allowed @> jsonb_build_array(c.user_id::text)
                  and n.used<n.slots
                  and n.used_cpu+w.cpu<=n.cpu
                  and n.used_memory+w.memory_mib<=n.memory_mib
                  and n.used_disk+w.disk_mib<=n.disk_mib
              )) as "canWake"
      from cloud_computers c
      join cloud_workstations w on w.computer_id = c.id
      where c.id = ${computerId} and c.user_id = ${userId} and c.destroyed_at is null
      for update of w`)
    if (!row) return { status: 'unavailable' }
    if (row.ready && row.daemon) {
      const url = routes.get(row.daemon)
      return url ? { status: 'ready', url, daemon: row.daemon } : { status: 'unavailable' }
    }
    if (row.desired === 'running' && row.phase === 'starting') return { status: 'starting' }
    if (row.canWake) {
      await tx.execute(sql`
        update cloud_workstations
        set generation = generation + 1,
            desired = 'running',
            phase = 'starting',
            issue = null,
            next_check = clock_timestamp()
        where computer_id = ${computerId}
          and desired in ('stopped', 'sleeping')
          and phase = 'stopped'
          and token is null`)
      return { status: 'starting' }
    }
    return { status: 'unavailable' }
  })
}

export type GatewayToolReply =
  | { ok: true; result: Record<string, unknown> }
  | { ok: false; status: number; error: string }

export async function invokeGatewayTool(
  url: string,
  envelope: GatewayToolEnvelope,
  timeoutMs = 20000,
): Promise<GatewayToolReply> {
  return new Promise<GatewayToolReply>((resolve) => {
    let settled = false
    const finish = (reply: GatewayToolReply) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        ws.terminate()
      } catch {
        /* ignore */
      }
      resolve(reply)
    }
    const ws = new WebSocket(url, ['tools', 'v1'], {
      maxPayload: 2 * 1024 * 1024,
      handshakeTimeout: Math.min(5000, timeoutMs),
    })
    const timer = setTimeout(
      () => finish({ ok: false, status: 504, error: 'tool_timeout' }),
      timeoutMs,
    )
    timer.unref()
    ws.once('error', () => finish({ ok: false, status: 502, error: 'workstation_unavailable' }))
    ws.once('close', () => finish({ ok: false, status: 502, error: 'workstation_unavailable' }))
    ws.once('open', () => {
      try {
        ws.send(JSON.stringify(envelope))
      } catch {
        finish({ ok: false, status: 502, error: 'workstation_unavailable' })
      }
    })
    ws.once('message', (raw, isBinary) => {
      if (isBinary) return finish({ ok: false, status: 502, error: 'failed' })
      try {
        const text = (
          Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw as Buffer)
        ).toString('utf8')
        const parsed = JSON.parse(text) as GatewayToolReply
        if (parsed && typeof parsed === 'object' && parsed.ok === true && parsed.result) {
          return finish({ ok: true, result: parsed.result })
        }
        if (
          parsed &&
          typeof parsed === 'object' &&
          parsed.ok === false &&
          typeof parsed.error === 'string' &&
          /^[a-z_]{1,40}$/.test(parsed.error)
        ) {
          const status =
            typeof parsed.status === 'number' && parsed.status >= 400 && parsed.status <= 599
              ? parsed.status
              : 502
          return finish({ ok: false, status, error: parsed.error })
        }
        finish({ ok: false, status: 502, error: 'failed' })
      } catch {
        finish({ ok: false, status: 502, error: 'failed' })
      }
    })
  })
}

export function createComputerToolHandler(
  db: Database,
  routes: Map<string, string>,
  canAccess: (userId: string) => boolean,
  invoke: typeof invokeGatewayTool = invokeGatewayTool,
) {
  const h = new Hono()
  h.use('/:id/tools', bodyLimit({ maxSize: 1600000 }))
  h.post('/:id/tools', async (c) => {
    c.header('Cache-Control', 'no-store')
    const id = c.req.param('id')
    const authHeader = c.req.header('Authorization')
    if (
      !z.string().uuid().safeParse(id).success ||
      !authHeader?.startsWith('Bearer ') ||
      !/^[0-9a-f]{64}$/.test(authHeader.slice(7))
    )
      return c.json({ error: 'unauthorized' }, 401)
    const bearer = authHeader.slice(7)
    const parsed = botToolRequest.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'invalid_request' }, 400)
    const data = parsed.data
    const auth = await authorizeBotTool(db, id, bearer, {
      turnId: data.turnId,
      claimId: data.claimId,
      generation: data.generation,
    })
    if (!auth) return c.json({ error: 'unauthorized' }, 401)
    if (data.op === 'authorize') {
      const allowed =
        auth.computerAccess !== 'isolated' && auth.ownerPrivateTurn && canAccess(auth.userId)
      return c.json({
        allowed,
        access: allowed ? auth.computerAccess : ('isolated' as const),
      })
    }
    if (
      !auth.ownerPrivateTurn ||
      !canAccess(auth.userId) ||
      !toolAllowedForAccess(data.op, auth.computerAccess)
    )
      return c.json({ error: 'access_denied' }, 403)
    const target = await resolveWorkstationRoute(db, id, auth.userId, routes)
    if (target.status === 'starting') return c.json({ error: 'workstation_starting' }, 503)
    if (target.status !== 'ready') return c.json({ error: 'workstation_unavailable' }, 409)
    const { turnId, claimId, generation, ...toolPayload } = data
    const validated = computerToolPayload.safeParse(toolPayload)
    if (!validated.success) return c.json({ error: 'invalid_request' }, 400)
    const reply = await invoke(target.url, {
      computerId: id,
      token: bearer,
      turnId,
      claimId,
      generation,
      request: validated.data,
    })
    if (!reply.ok) return c.json({ error: reply.error }, reply.status as 400)
    return c.json(reply.result, 200)
  })
  return h
}
