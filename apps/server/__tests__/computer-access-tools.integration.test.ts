import { installComputeOwners } from './fixtures/compute-owners'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import * as schema from '../src/db/schema'
import type { HarnessRelease } from '../src/lib/harness-contract'
import { runtimeCredential } from '../src/lib/project-agent'
import {
  authorizeBotTool,
  createComputerToolHandler,
  gatewayToolEnvelope,
  isDesktopToolOp,
  toolAllowedForAccess,
} from '../src/modules/compute/services/computer-access.service'
import { advertise, offerKey } from '../src/modules/agents/services/harness-scheduler.service'
import { DesktopArbitrator } from '../src/ws/computer-access.gateway'

process.env.JWT_SECRET ??= 'test-computer-access-tools-secret-'.repeat(2)
const { createComputerControlHandler } = await import(
  '../src/modules/compute/routes/computer-control.handler'
)

const ns = 'test_access_tools_' + randomUUID().replaceAll('-', '')
const client = postgres(
  process.env.DATABASE_URL ?? 'postgresql://shadow:shadow@127.0.0.1:5432/shadow',
  {
    connection: { search_path: ns },
    onnotice: () => {},
  },
)
const db = drizzle(client, { schema })
const ownerId = randomUUID()
const otherMemberId = randomUUID()
const projectId = 'proj_' + randomUUID().replaceAll('-', '').slice(0, 12)
const daemon = 'daemon-tools-test'
const release: HarnessRelease = {
  releaseId: 'studio-opencode-v1',
  harnessId: 'ninoid-opencode',
  harnessVersion: '2.6.7',
  sdkVersion: '0.1.41',
  imageId: 'sha256:' + 'c'.repeat(64),
}
const model = 'openai/gpt-5.4-mini'
const baseTables = [
  'cloud_computers',
  'cloud_workstations',
  'cloud_computer_drives',
  'cloud_drive_plans',
  'cloud_access_nodes',
  'cloud_hostings',
  'cloud_hosting_revisions',
  'cloud_harness_nodes',
  'cloud_harness_leases',
  'cloud_studio_hostings',
  'cloud_compute_allocations',
  'sandbox_snapshots',
]

beforeAll(async () => {
  await client.unsafe('create schema ' + ns)
  await installComputeOwners(client, ownerId, otherMemberId)
  for (const name of baseTables) {
    await client.unsafe(
      'create table ' + ns + '.' + name + ' (like public.' + name + ' including all)',
    )
  }
  await client.unsafe(`
    create table ${ns}.studio_service_access_v1 (
      project_key text not null,
      actor_id text not null,
      role text not null
    );
    create table ${ns}.studio_agent_registrations (
      project_id text not null,
      id text not null,
      payload jsonb not null
    );
    create table ${ns}.studio_bot_conversations (
      id uuid primary key,
      project text not null,
      bot text not null,
      member text not null
    );
    create table ${ns}.studio_bot_turns (
      id uuid primary key,
      conversation_id uuid not null,
      sender text not null,
      status text not null,
      claim_id uuid,
      generation integer not null,
      lease_until timestamptz
    );
    create view ${ns}.application_subjects_v1 as
      select project_id as resource_id,id as subject_id,payload #>> '{_actor,id}' as actor_id
      from ${ns}.studio_agent_registrations where payload->>'state'='registered';
    create table ${ns}.application_native_access_v1(resource_id text,subject_id text,actor_id text,model text);
    create view ${ns}.application_private_claims_v1 as
      select c.project as resource_id,c.bot as subject_id,c.member as actor_id,
        t.id as operation_id,t.claim_id,t.generation
      from ${ns}.studio_bot_turns t join ${ns}.studio_bot_conversations c on c.id=t.conversation_id
      where c.member=t.sender and t.status='running' and t.lease_until>clock_timestamp();
  `)
})

beforeEach(async () => {
  await client.unsafe(
    'truncate ' +
      [
        ...baseTables,
        'studio_service_access_v1',
        'studio_agent_registrations',
        'studio_bot_conversations',
        'studio_bot_turns',
        'application_native_access_v1',
      ]
        .map((t) => ns + '.' + t)
        .join(','),
  )
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

afterAll(async () => {
  await client.unsafe('drop schema if exists ' + ns + ' cascade')
  await client.end()
})

async function seedComputer(workstationState: 'ready' | 'stopped' | 'sleeping' = 'ready') {
  const computerId = randomUUID()
  const workspaceId = randomUUID()
  const wsToken = randomUUID()
  await db.insert(schema.sandboxSnapshots).values({
    workspaceId,
    userId: ownerId,
    name: 'Owner Box',
    revision: 1,
    manifest: { version: 1, bucket: 'test-bucket', entries: [] },
    files: null,
  })
  await db.insert(schema.cloudComputers).values({
    id: computerId,
    userId: ownerId,
    publicId: 'managed-' + computerId,
    workspaceId,
    requestKey: randomUUID(),
    requestDigest: 'd'.repeat(64),
  })
  await db.insert(schema.accessNodes).values({
    daemon,
    usersAllowed: [ownerId],
    slots: 2,
    cpu: 4,
    memoryMiB: 8192,
    diskMiB: 4096,
    expiresAt: new Date(Date.now() + 60000),
  })
  await db.insert(schema.workstations).values({
    computerId,
    generation: 1,
    desired: workstationState === 'ready' ? 'running' : workstationState,
    phase: workstationState === 'ready' ? 'ready' : 'stopped',
    cpu: 1,
    memoryMiB: 1536,
    diskMiB: 512,
    idleMinutes: 30,
    daemon: workstationState === 'ready' ? daemon : null,
    token: workstationState === 'ready' ? wsToken : null,
    epoch: workstationState === 'ready' ? 1 : null,
    expiresAt: workstationState === 'ready' ? new Date(Date.now() + 60000) : null,
  })
  await client.unsafe(
    `insert into ${ns}.studio_service_access_v1 (project_key, actor_id, role) values ($1, $2, 'owner'), ($1, $3, 'editor')`,
    [projectId, ownerId, otherMemberId],
  )
  return { computerId, workspaceId }
}

async function seedStudioBot(
  computerId: string,
  computerAccess: 'isolated' | 'workspace' | 'desktop',
  offers: Record<string, string>,
) {
  const hostingId = randomUUID()
  const botId = 'agent-' + randomUUID().replaceAll('-', '')
  const leaseToken = randomUUID()
  const identity = createHash('sha256').update(hostingId).digest('hex')
  const bearer = runtimeCredential(leaseToken, computerId, hostingId)
  const credentialHash = createHash('sha256').update(bearer).digest('hex')

  await db.insert(schema.hostings).values({
    id: hostingId,
    userId: ownerId,
    name: 'Owner Box',
    daemon,
    desired: 'running',
    phase: 'ready',
    cpu: 1,
    memoryMiB: 1536,
    diskMiB: 512,
    idleMinutes: 0,
    observedGeneration: 1,
    observedRevision: 1,
    heartbeatAt: new Date(),
  })
  await db.insert(schema.hostingRevisions).values({ hostingId, revision: 1, release })
  await db.insert(schema.studioHostings).values({
    computerId,
    hostingId,
    userId: ownerId,
    projectId,
    botId,
    computerAccess,
    intent: randomUUID(),
    revision: 1,
    model,
    requestDigest: createHash('sha256').update(botId).digest('hex'),
  })
  await client`insert into application_native_access_v1 values(${projectId},${botId},${ownerId},${model})`
  await db.insert(schema.harnessLeases).values({
    hostingId,
    daemon,
    token: leaseToken,
    identity,
    studioCredentialHash: credentialHash,
    expiresAt: new Date(Date.now() + 60000),
  })
  await client.unsafe(
    `insert into ${ns}.studio_agent_registrations (project_id, id, payload) values ($1, $2, $3::jsonb)`,
    [projectId, botId, JSON.stringify({ state: 'registered', _actor: { id: ownerId } })],
  )
  offers[
    offerKey({ hostingId, userId: ownerId, releaseId: release.releaseId, imageId: release.imageId })
  ] = identity
  await advertise(
    db,
    daemon,
    4,
    offers,
    { cpu: 8, memoryMiB: 16384, diskMiB: 8192 },
    {
      release,
      model,
      users: [ownerId],
    },
  )
  return { hostingId, botId, bearer }
}

async function seedTurn(opts: {
  botId: string
  member: string
  sender: string
  status?: string
  leaseMs?: number
}) {
  const convId = randomUUID()
  const turnId = randomUUID()
  const claimId = randomUUID()
  const generation = 1
  await client.unsafe(
    `insert into ${ns}.studio_bot_conversations (id, project, bot, member) values ($1, $2, $3, $4)`,
    [convId, projectId, opts.botId, opts.member],
  )
  await client.unsafe(
    `insert into ${ns}.studio_bot_turns (id, conversation_id, sender, status, claim_id, generation, lease_until)
     values ($1, $2, $3, $4, $5, $6, clock_timestamp() + make_interval(secs => $7))`,
    [
      turnId,
      convId,
      opts.sender,
      opts.status ?? 'running',
      claimId,
      generation,
      Math.round((opts.leaseMs ?? 60000) / 1000),
    ],
  )
  return { turnId, claimId, generation }
}

it('enforces isolated/workspace/desktop boundaries and owner-only private chat over HTTP + WebSocket', async () => {
  const { computerId } = await seedComputer('ready')
  const offers: Record<string, string> = {}
  const isolatedBot = await seedStudioBot(computerId, 'isolated', offers)
  const workspaceBot = await seedStudioBot(computerId, 'workspace', offers)
  const desktopBotA = await seedStudioBot(computerId, 'desktop', offers)
  const desktopBotB = await seedStudioBot(computerId, 'desktop', offers)

  // Real WebSocket tool server exercising the ['tools', 'v1'] protocol,
  // DB re-verification via authorizeBotTool, and DesktopArbitrator mutex.
  const desktopMutex = new DesktopArbitrator(5000, 10000)
  const executed: Array<{ hostingId: string; op: string }> = []
  const httpServer = createServer((_, res) => res.writeHead(404).end())
  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: () => 'tools',
  })
  httpServer.on('upgrade', (req, socket, head) => {
    const protos = req.headers['sec-websocket-protocol']?.split(',').map((s) => s.trim())
    if (req.url !== '/access' || protos?.[0] !== 'tools' || protos[1] !== 'v1') {
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.once('message', (raw) => {
        void (async () => {
          const parsed = gatewayToolEnvelope.parse(JSON.parse(raw.toString()))
          const auth = await authorizeBotTool(db, parsed.computerId, parsed.token, {
            turnId: parsed.turnId,
            claimId: parsed.claimId,
            generation: parsed.generation,
          })
          if (!auth) {
            ws.send(JSON.stringify({ ok: false, status: 401, error: 'unauthorized' }))
            ws.close()
            return
          }
          if (
            !auth.ownerPrivateTurn ||
            !toolAllowedForAccess(parsed.request.op, auth.computerAccess)
          ) {
            ws.send(JSON.stringify({ ok: false, status: 403, error: 'access_denied' }))
            ws.close()
            return
          }
          let release: (() => void) | undefined
          if (isDesktopToolOp(parsed.request.op)) {
            const acquired = desktopMutex.acquireBot(
              auth.hostingId,
              parsed.request.op !== 'screenshot',
            )
            if (!acquired) {
              ws.send(JSON.stringify({ ok: false, status: 409, error: 'desktop_busy' }))
              ws.close()
              return
            }
            release = acquired
          }
          try {
            executed.push({ hostingId: auth.hostingId, op: parsed.request.op })
            ws.send(JSON.stringify({ ok: true, result: { ok: true, op: parsed.request.op } }))
          } finally {
            release?.()
            ws.close()
          }
        })()
      })
    })
  })
  httpServer.listen(0, '127.0.0.1')
  await once(httpServer, 'listening')
  const addr = httpServer.address()
  if (!addr || typeof addr === 'string') throw Error('No gateway port')
  const gatewayUrl = `ws://127.0.0.1:${addr.port}/access`
  const routes = new Map([[daemon, gatewayUrl]])

  try {
    // Exercise the actual mounted handler inside createComputerControlHandler (no user JWT!).
    vi.stubEnv('SHADOW_ACCESS_ROUTES', JSON.stringify({ [daemon]: gatewayUrl }))
    vi.stubEnv('SHADOW_ACCESS_USERS', ownerId)
    vi.stubEnv('SHADOW_SANDBOX_CODE_USERS', ownerId)
    const controlApp = createComputerControlHandler(db, ownerId, ownerId)
    const call = (bearer: string, body: object) =>
      controlApp.request(`/${computerId}/tools`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + bearer,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      })

    // 1. isolated Bot in owner private chat: never authorized or allowed.
    const isoTurn = await seedTurn({ botId: isolatedBot.botId, member: ownerId, sender: ownerId })
    const isoAuth = await call(isolatedBot.bearer, { op: 'authorize', ...isoTurn })
    expect(isoAuth.status).toBe(200)
    expect(await isoAuth.json()).toEqual({ allowed: false, access: 'isolated' })
    expect((await call(isolatedBot.bearer, { op: 'list', path: '', ...isoTurn })).status).toBe(403)

    // 2. workspace Bot in owner private chat: workspace ops allowed, desktop ops denied.
    const wsTurn = await seedTurn({ botId: workspaceBot.botId, member: ownerId, sender: ownerId })
    const wsAuth = await call(workspaceBot.bearer, { op: 'authorize', ...wsTurn })
    expect(await wsAuth.json()).toEqual({ allowed: true, access: 'workspace' })
    const listRes = await call(workspaceBot.bearer, { op: 'list', path: '', ...wsTurn })
    expect(listRes.status).toBe(200)
    expect(await listRes.json()).toEqual({ ok: true, op: 'list' })
    expect((await call(workspaceBot.bearer, { op: 'screenshot', ...wsTurn })).status).toBe(403)
    expect((await call(workspaceBot.bearer, { op: 'click', x: 1, y: 1, ...wsTurn })).status).toBe(
      403,
    )

    // 3. desktop Bot in group chat (member = ''): denied!
    const groupTurn = await seedTurn({ botId: desktopBotA.botId, member: '', sender: ownerId })
    expect(
      await (await call(desktopBotA.bearer, { op: 'authorize', ...groupTurn })).json(),
    ).toEqual({
      allowed: false,
      access: 'isolated',
    })
    expect((await call(desktopBotA.bearer, { op: 'list', path: '', ...groupTurn })).status).toBe(
      403,
    )

    // 4. desktop Bot in ANOTHER project member's private chat: denied!
    const otherTurn = await seedTurn({
      botId: desktopBotA.botId,
      member: otherMemberId,
      sender: otherMemberId,
    })
    expect(
      await (await call(desktopBotA.bearer, { op: 'authorize', ...otherTurn })).json(),
    ).toEqual({
      allowed: false,
      access: 'isolated',
    })
    expect((await call(desktopBotA.bearer, { op: 'screenshot', ...otherTurn })).status).toBe(403)

    // 5. Completed or wrong-claimId turn: denied!
    const doneTurn = await seedTurn({
      botId: desktopBotA.botId,
      member: ownerId,
      sender: ownerId,
      status: 'completed',
    })
    expect((await call(desktopBotA.bearer, { op: 'screenshot', ...doneTurn })).status).toBe(403)

    // 6. Owner private chat with desktop Bot A succeeds; competing desktop Bot B gets 409 desktop_busy,
    //    while Bot B's workspace op still succeeds!
    const turnA = await seedTurn({ botId: desktopBotA.botId, member: ownerId, sender: ownerId })
    const turnB = await seedTurn({ botId: desktopBotB.botId, member: ownerId, sender: ownerId })
    const clickA = await call(desktopBotA.bearer, { op: 'click', x: 100, y: 100, ...turnA })
    expect(clickA.status).toBe(200)
    const clickB = await call(desktopBotB.bearer, { op: 'click', x: 200, y: 200, ...turnB })
    expect(clickB.status).toBe(409)
    expect(await clickB.json()).toEqual({ error: 'desktop_busy' })
    const listB = await call(desktopBotB.bearer, { op: 'list', path: '', ...turnB })
    expect(listB.status).toBe(200)

    // 7. Human noVNC input preempts Bot A's desktop lease and blocks Bot A's next desktop mutation.
    expect(desktopMutex.onHumanInput()).toBe(true)
    const clickAfterHuman = await call(desktopBotA.bearer, { op: 'click', x: 50, y: 50, ...turnA })
    expect(clickAfterHuman.status).toBe(409)
    expect(await clickAfterHuman.json()).toEqual({ error: 'desktop_busy' })

    // A retained desktop is always private. Revoking model access also
    // invalidates tools, even before the supervisor withdraws the lease.
    await client`update cloud_workstations set retain_home=true`
    expect((await call(desktopBotB.bearer, { op: 'list', path: '', ...turnB })).status).toBe(401)
    await client`update cloud_workstations set retain_home=false`
    await client`delete from application_native_access_v1 where subject_id=${desktopBotB.botId}`
    expect((await call(desktopBotB.bearer, { op: 'list', path: '', ...turnB })).status).toBe(401)

    // 8. Revoking Bot A's Studio hosting immediately invalidates its credential (401).
    await db
      .update(schema.studioHostings)
      .set({ revokedAt: new Date() })
      .where(eq(schema.studioHostings.hostingId, desktopBotA.hostingId))
    expect((await call(desktopBotA.bearer, { op: 'list', path: '', ...turnA })).status).toBe(401)
    expect(executed.map((e) => e.op)).toEqual(['list', 'click', 'list'])
  } finally {
    wss.close()
    httpServer.close()
  }
})

it('wakes a sleeping workstation on an authorized Bot tool call and returns 503 workstation_starting', async () => {
  const sleeping = await seedComputer('sleeping')
  const wakeOffers: Record<string, string> = {}
  const wakeBot = await seedStudioBot(sleeping.computerId, 'workspace', wakeOffers)
  const wakeTurn = await seedTurn({ botId: wakeBot.botId, member: ownerId, sender: ownerId })
  const routes = new Map([[daemon, 'ws://127.0.0.1:3710/access']])
  const wakeApp = createComputerToolHandler(db, routes, (id) => id === ownerId)
  const wakeRes = await wakeApp.request(`/${sleeping.computerId}/tools`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + wakeBot.bearer,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ op: 'list', path: '', ...wakeTurn }),
  })
  expect(wakeRes.status).toBe(503)
  expect(await wakeRes.json()).toEqual({ error: 'workstation_starting' })
  const [wsRow] = await db
    .select()
    .from(schema.workstations)
    .where(eq(schema.workstations.computerId, sleeping.computerId))
  expect(wsRow?.desired).toBe('running')
  expect(wsRow?.phase).toBe('starting')
  expect(wsRow?.generation).toBe(2)
})
