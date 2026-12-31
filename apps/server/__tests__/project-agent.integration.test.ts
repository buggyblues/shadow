import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import { Hono } from 'hono'
import postgres from 'postgres'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import * as schema from '../src/db/schema'
import { harnessCatalog } from '../src/lib/harness-contract'
import { encodeSnapshot, workspaceClient } from '../src/lib/workspace-objects'
import { createAgentRuntimeHandler } from '../src/modules/agents/routes/agent-runtime.handler'
import { createAgentEventHandler } from '../src/modules/agents/routes/agent-trigger.handler'
import { runDueTriggers, triggerPolicy } from '../src/modules/agents/services/agent-trigger.service'
import {
  applicationChallenge,
  createApplicationSessionHandler,
} from '../src/modules/applications/routes/application-session.handler'
import { ProjectChannels } from '../src/modules/projects/services/project-channels'
import { ProjectIM } from '../src/modules/projects/services/project-im'
import { installComputeOwners } from './fixtures/compute-owners'
import { assignProjectWorker, livePrompt, runProjectWorker } from './fixtures/project-worker'
import { installWorkspaceAccounting } from './fixtures/workspace-accounting'

process.env.JWT_SECRET ??= 'local-tests-only'
const { createComputerControlHandler } = await import(
  '../src/modules/compute/routes/computer-control.handler'
)
const { deviceToken, withDevices } = await import('./fixtures/compute-auth')
const ns = 'turns_' + randomUUID().replaceAll('-', '')
const client = postgres(
  process.env.DATABASE_URL ?? 'postgresql://shadow:shadow@127.0.0.1:5432/shadow',
  { connection: { search_path: ns } },
)
const db = drizzle(client, { schema })
const owner = randomUUID(),
  other = randomUUID(),
  bucket = 'shadow-project-' + randomUUID()
const rust = process.env.SHADOW_TEST_RUSTFS === '1' ? workspaceClient() : null
const image = process.env.SHADOW_TEST_NINOID
const imageId = image
  ? execFileSync('docker', ['image', 'inspect', '--format', '{{.Id}}', image], {
      encoding: 'utf8',
    }).trim()
  : 'sha256:' + 'a'.repeat(64)
const release = {
  releaseId: 'v1',
  harnessId: 'ninoid-deepseek',
  harnessVersion: '0.3.0-rc.4',
  sdkVersion: '0.1.41',
  imageId,
}
const releaseConfig = JSON.stringify([release])
const catalog = harnessCatalog(releaseConfig)
const app = new Hono()
const mount = '/api/v1/studio/projects'
beforeAll(async () => {
  if (rust) await rust.makeBucket(bucket)
  for (const [k, v] of Object.entries({
    SHADOW_WORKSPACE_BUCKET: bucket,
    SHADOW_HARNESS_RELEASES: releaseConfig,
    SHADOW_AGENT_RELEASE: release.releaseId,
    SHADOW_AGENT_NETWORK: 'shadow-ninoid-local',
    SHADOW_AGENT_ORIGIN: 'https://test.invalid',
    SHADOW_AGENT_MODEL: 'deepseek-v4-flash',
    SHADOW_AGENT_MODEL_KEY: 'fixture-model',
    SHADOW_SANDBOX_CODE_USERS: owner,
    SHADOW_SANDBOX_USERS: owner,
    SHADOW_HARNESS_USERS: owner,
  }))
    vi.stubEnv(k, v)
  await client.unsafe('create schema ' + ns)
  await installComputeOwners(client, owner, other)
  for (const table of [
    'cloud_workstations',
    'cloud_computer_drives',
    'cloud_drive_plans',
    'cloud_compute_allocations',
    'cloud_access_nodes',
    'cloud_computers',
    'cloud_agent_turns',
    'project_computers',
    'cloud_agent_triggers',
    'cloud_application_sessions',
    'channels',
    'members',
    'servers',
    'messages',
    'channel_members',
    'cloud_hostings',
    'cloud_harness_nodes',
    'cloud_studio_hostings',
    'cloud_harness_leases',
    'cloud_hosting_revisions',
    'cloud_hosting_operations',
    'sandbox_snapshots',
    'cloud_harness_checkpoints',
    'cloud_sandbox_jobs',
  ])
    await client.unsafe(
      'create table ' + ns + '.' + table + ' (like public.' + table + ' including all)',
    )
  await installWorkspaceAccounting(client)
  app.route('/applications', createApplicationSessionHandler(db, triggerPolicy(catalog)))
  app.route('/events', createAgentEventHandler(db, triggerPolicy(catalog)))
  app.route(mount, createAgentRuntimeHandler(db, catalog))
  app.route(
    '/computers',
    withDevices(
      db,
      createComputerControlHandler(db, owner + ',' + other, owner + ',' + other, catalog),
    ),
  )
})
afterAll(async () => {
  await client.unsafe('drop schema if exists ' + ns + ' cascade')
  await client.end()
  vi.unstubAllEnvs()
  if (rust) {
    for await (const obj of rust.listObjectsV2(bucket, '', true))
      if (obj.name) await rust.removeObject(bucket, obj.name)
    await rust.removeBucket(bucket)
  }
})
function call(
  path: string,
  body?: object,
  userId = owner,
  method = body ? 'POST' : 'GET',
  server = app,
) {
  return server.request('/computers' + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + deviceToken(userId),
      'Content-Type': 'application/json',
      'Idempotency-Key': randomUUID(),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
}
async function project() {
  const id = randomUUID(),
    workspaceId = randomUUID()
  const files = [
    { name: 'dir/file', content: 'seed' },
    { name: 'obsolete', content: 'remove me' },
  ]
  await db.insert(schema.sandboxSnapshots).values({
    workspaceId,
    userId: owner,
    name: 'Workspace',
    revision: 1,
    ...(rust ? await encodeSnapshot(owner, files) : { files }),
  })
  await db.insert(schema.cloudComputers).values({
    id,
    publicId: 'managed-' + id,
    userId: owner,
    workspaceId,
    requestKey: id,
    requestDigest: id,
  })
  return id
}
const send = (id: string, clientId = randomUUID(), text = 'draft', revision = 1) =>
  call('/' + id + '/turns', { text, clientId, revision })
async function assign(id: string, daemon: string) {
  const { lease, binding, token, hostingId } = await assignProjectWorker(
    { db, owner, release, id },
    daemon,
  )
  const runtime = (path: string, body?: object, auth = token) =>
    app.request(mount + '/' + id + '/bot-runtime/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + auth, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    })
  const register = (runtimeOwner: string) =>
    runtime('runtime', { protocol: 2, runtimeOwner, provider: 'deepseek-harness' })
  const expire = async () => {
    await db.delete(schema.harnessNodes).where(eq(schema.harnessNodes.daemon, daemon))
    return db
      .update(schema.harnessLeases)
      .set({ expiresAt: sql`now()-interval '10 seconds'` })
      .where(eq(schema.harnessLeases.token, lease.token))
  }
  return { runtime, register, binding, lease, hostingId, token, expire }
}
it('serializes first send, fences terminal events and never returns credentials', async () => {
  const id = await project(),
    clientId = randomUUID()
  expect((await send(id, clientId, 'draft', 2)).status).toBe(409)
  const receipts = await Promise.all([send(id, clientId), send(id, clientId)])
  expect(receipts.map((r) => r.status).sort()).toEqual([200, 202])
  expect((await send(id, clientId, 'different')).status).toBe(409)
  expect((await call('/' + id + '/turns', undefined, other)).status).toBe(404)
  expect((await call('/' + id + '/agent', { revision: 1 }, other, 'PUT')).status).toBe(403)
  const { runtime, register, lease, token, hostingId } = await assign(id, 'one')
  expect((await runtime('whoami', undefined, lease.token)).status).toBe(401)
  expect(await (await runtime('whoami')).json()).toMatchObject({
    botId: hostingId,
    projectId: id,
    protocol: 2,
  })
  const runtimeOwner = randomUUID(),
    claimId = randomUUID()
  expect(
    (await runtime('runtime', { protocol: 2, runtimeOwner, provider: 'opencode' })).status,
  ).toBe(400)
  expect((await register(runtimeOwner)).status).toBe(200)
  expect((await register(randomUUID())).status).toBe(409)
  const claim = () => runtime('turns/claim', { runtimeOwner, claimId })
  const { turn } = (await (await claim()).json()) as { turn: { id: string; generation: number } }
  expect(turn).toMatchObject({ clientId, generation: 1, eventSeq: 0, text: 'draft' })
  expect(await (await claim()).json()).toEqual({ turn })
  expect(
    await (await runtime('turns/claim', { runtimeOwner, claimId: randomUUID() })).json(),
  ).toEqual({ turn: null })
  const proof = { claimId, generation: 1 },
    event = { ...proof, eventSeq: 1, status: 'completed', reply: 'done' }
  const path = 'turns/' + turn.id
  expect((await runtime(path + '/renew', { ...proof, generation: 2 })).status).toBe(409)
  expect((await runtime(path + '/events', event)).status).toBe(409)
  expect((await runtime(path + '/renew', proof)).status).toBe(200)
  expect((await runtime(path + '/events', { ...event, eventSeq: 2 })).status).toBe(409)
  for (let i = 0; i < 2; i++) expect((await runtime(path + '/events', event)).status).toBe(200)
  expect((await runtime(path + '/events', { ...event, reply: 'collision' })).status).toBe(409)
  expect((await call('/' + id + '/turns/' + turn.id + '/cancel', {})).status).toBe(409)
  const list = await (await call('/' + id + '/turns')).json()
  expect(list).toMatchObject({ turns: [{ status: 'saving', reply: 'done', checkpoint: null }] })
  const response = JSON.stringify([list, await (await call('')).json()])
  for (const secret of [lease.token, token, 'fixture-model', claimId, runtimeOwner])
    expect(response.includes(secret)).toBe(false)
})
it('requeues a lost claim before renewal, interrupts uncertain calls and revokes cancelled writers', async () => {
  const id = await project()
  await send(id)
  async function start(daemon: string) {
    const worker = await assign(id, daemon),
      runtimeOwner = randomUUID(),
      claimId = randomUUID()
    await worker.register(runtimeOwner)
    const { turn } = (await (
      await worker.runtime('turns/claim', { runtimeOwner, claimId })
    ).json()) as { turn: { id: string; generation: number } | null }
    return { ...worker, turn, claimId }
  }
  const a = await start('a')
  await a.expire()
  const b = await start('b')
  expect(b.turn).toMatchObject({ id: a.turn?.id, generation: 2 })
  expect((await a.runtime('whoami')).status).toBe(401)
  expect(
    (await b.runtime('turns/' + b.turn?.id + '/renew', { generation: 2, claimId: b.claimId }))
      .status,
  ).toBe(200)
  await b.expire()
  const c = await start('c')
  expect(c.turn).toBeNull()
  expect(await (await call('/' + id + '/turns')).json()).toMatchObject({
    turns: [{ status: 'interrupted' }],
  })
  const turn = await send(id)
  const receipt = (await turn.json()) as { turn: { id: string } }
  await c.expire()
  const d = await start('d')
  expect(d.turn?.id).toBe(receipt.turn.id)
  const path = '/' + id + '/turns/' + d.turn?.id + '/cancel'
  expect((await call(path, {}, other)).status).toBe(404)
  expect((await call(path, {})).status).toBe(200)
  expect((await call(path, {})).status).toBe(200)
  expect((await d.runtime('whoami')).status).toBe(401)
})

it.skipIf(!rust || !image)(
  'runs the actual headless Ninoid driver through Shadow and commits the answer with the RustFS snapshot',
  async () => {
    const id = await project()
    const live = process.env.SHADOW_TEST_LIVE_MODEL === '1'
    const prompt = livePrompt
    const messageId = randomUUID()
    const ask = (start: boolean) =>
      db.transaction((tx) =>
        new ProjectIM(new ProjectChannels(tx, id, owner, 'owner')).agent(
          'general',
          messageId,
          start,
        ),
      )
    if (live) {
      await client`INSERT INTO project_computers(project_key,user_id,computer_id) VALUES(${id},${owner},${id})`
      const room = await db.transaction((tx) =>
        new ProjectChannels(tx, id, owner, 'owner').room('general', 'create'),
      )
      await client`INSERT INTO messages(id,channel_id,author_id,project_request_id,content,project_input_hash,project_position)
        VALUES(${messageId},${room},${owner},${randomUUID()},${prompt},${'a'.repeat(64)},1)`
      expect(await ask(true)).toMatchObject({ status: 'queued' })
    } else {
      expect((await send(id)).status).toBe(202)
    }
    await runProjectWorker({
      db,
      client,
      owner,
      release,
      id,
      app,
      live,
      turns: async () => (await call('/' + id + '/turns')).json(),
    })
    if (live) expect(await ask(false)).toMatchObject({ status: 'completed', reply: 'done' })
  },
  120000,
)

it('coalesces overdue schedules across coordinators without overlapping work or losing revocations', async () => {
  const id = await project()
  const path = '/' + id + '/triggers'
  expect((await call(path, { kind: 'schedule', prompt: 'empty', intervalMinutes: 0 })).status).toBe(
    400,
  )
  const created = await call(path, { kind: 'schedule', prompt: 'check', intervalMinutes: 5 })
  expect(created.status).toBe(201)
  const { trigger } = (await created.json()) as { trigger: { id: string } }
  const due = () =>
    db.execute(
      sql`update cloud_agent_triggers set next_run_at=now()-interval '6 hours 2 minutes' where id=${trigger.id}`,
    )
  await due()
  const policy = triggerPolicy(catalog)
  await Promise.all([runDueTriggers(db, policy), runDueTriggers(db, policy)])
  const list = async () => (await (await call('/' + id + '/turns')).json()) as { turns: unknown[] }
  expect((await list()).turns).toEqual([
    expect.objectContaining({ origin: 'schedule', input: 'check', triggerId: trigger.id }),
  ])
  await due()
  await runDueTriggers(db, policy)
  expect((await list()).turns.length).toBe(1)
  expect(await (await call(path)).json()).toMatchObject({ triggers: [{ issue: 'still_running' }] })
  await due()
  await runDueTriggers(db, () => undefined)
  expect(await (await call(path)).json()).toMatchObject({ triggers: [{ issue: 'agent_disabled' }] })
  const url = path + '/' + trigger.id
  expect((await call(url, { action: 'pause', version: 1 }, other)).status).toBe(404)
  expect((await call(url, { action: 'pause', version: 1 })).status).toBe(200)
  expect((await call(url, { action: 'resume', version: 1 })).status).toBe(409)
  expect((await call(url, { action: 'resume', version: 2 })).status).toBe(200)
  expect((await call(url, { action: 'remove', version: 3 })).status).toBe(200)
  expect(await (await call(path)).json()).toEqual({ triggers: [] })
})
it('accepts a fixed webhook task only, deduplicates deliveries and invalidates rotated or paused secrets', async () => {
  const id = await project(),
    path = '/' + id + '/triggers'
  const created = await call(path, { kind: 'webhook', prompt: 'deliver' })
  const { trigger, secret } = (await created.json()) as { trigger: { id: string }; secret: string }
  expect(secret).toHaveLength(64)
  const list = await (await call(path)).text()
  expect(list).not.toContain(secret)
  expect(list).not.toContain('secretDigest')
  const event = randomUUID()
  const fire = (key: string, receipt: string = event, body = '{}') =>
    app.request('/events/' + trigger.id, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Idempotency-Key': receipt },
      body,
    })
  expect((await fire('0'.repeat(64))).status).toBe(404)
  expect((await fire(secret, event, '{"text":"injected"}')).status).toBe(400)
  const result = await Promise.all([fire(secret), fire(secret)])
  expect(result.map((r) => r.status).sort()).toEqual([200, 202])
  expect((await result[0]!.text()).includes('deliver')).toBe(false)
  expect((await fire(secret, randomUUID())).status).toBe(429)
  const url = path + '/' + trigger.id
  const rotated = (await (await call(url, { action: 'rotate', version: 1 })).json()) as {
    secret: string
  }
  expect((await fire(secret)).status).toBe(404)
  expect((await fire(rotated.secret)).status).toBe(200)
  expect((await call(url, { action: 'pause', version: 2 })).status).toBe(200)
  expect((await fire(rotated.secret)).status).toBe(404)
  expect(await (await call('/' + id + '/turns')).json()).toMatchObject({
    turns: [{ input: 'deliver', origin: 'webhook' }],
  })
})
it('blocks new work from every delegation while allowing a started turn to save', async () => {
  const id = await project(),
    key = randomUUID().replaceAll('-', '').repeat(2),
    path = '/' + id + '/triggers'
  const jobs = () => db.select().from(schema.agentTurns).where(eq(schema.agentTurns.computerId, id))
  const application = () =>
    app.request('/applications/session', {
      headers: { Authorization: 'Bearer application_' + key, Origin: 'null' },
    })
  expect(
    (await call('/' + id + '/applications', { challenge: applicationChallenge(key) })).status,
  ).toBe(201)
  const hook = (await (await call(path, { kind: 'webhook', prompt: 'deliver' })).json()) as {
    trigger: { id: string }
    secret: string
  }
  const fire = (secret: string) =>
    app.request('/events/' + hook.trigger.id, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + secret, 'Idempotency-Key': randomUUID() },
      body: '{}',
    })
  const schedule = (await (
    await call(path, { kind: 'schedule', prompt: 'update', intervalMinutes: 5 })
  ).json()) as { trigger: { id: string } }
  await db.execute(
    sql`update cloud_agent_triggers set next_run_at=clock_timestamp()-interval '1 minute' where id=${schedule.trigger.id}`,
  )
  expect((await send(id)).status).toBe(202)
  const worker = await assign(id, 'suspend'),
    runtimeOwner = randomUUID(),
    claimId = randomUUID()
  await worker.register(runtimeOwner)
  const claim = () => worker.runtime('turns/claim', { runtimeOwner, claimId })
  const { turn } = (await (await claim()).json()) as { turn: { id: string; generation: number } }
  const proof = { claimId, generation: turn.generation }
  const operation = (op: string, body: object = proof) =>
    worker.runtime('turns/' + turn.id + '/' + op, body)
  const pause = () => db.execute(sql`update users set suspended_at=now() where id=${owner}`)
  const restore = () => db.execute(sql`update users set suspended_at=null where id=${owner}`)
  await pause()
  try {
    expect((await operation('renew')).status).toBe(403)
    await restore()
    expect((await operation('renew')).status).toBe(200)
    await pause()
    expect((await application()).status).toBe(410)
    expect((await fire(hook.secret)).status).toBe(404)
    const paused = await send(id)
    expect(paused.status).toBe(401)
    expect(await paused.json()).toMatchObject({ code: 'SESSION_REVOKED' })
    expect((await claim()).status).toBe(403)
    expect(await runDueTriggers(db, triggerPolicy(catalog))).toBe(0)
    expect((await operation('renew')).status).toBe(200)
    expect(
      (await operation('events', { ...proof, eventSeq: 1, status: 'completed', reply: 'saved' }))
        .status,
    ).toBe(200)
    expect(await jobs()).toMatchObject([{ id: turn.id, status: 'saving', reply: 'saved' }])
    await db.execute(
      sql`update cloud_agent_triggers set active=false,secret_digest='revoked',issue='rotation_required',version=version+1 where id=${hook.trigger.id}`,
    )
  } finally {
    await restore()
  }
  const change = (action: string, version: number) =>
    call(path + '/' + hook.trigger.id, { action, version })
  expect((await change('resume', 2)).status).toBe(409)
  const rotated = (await (await change('rotate', 2)).json()) as { secret: string }
  expect((await change('resume', 3)).status).toBe(200)
  expect((await fire(hook.secret)).status).toBe(404)
  expect((await fire(rotated.secret)).status).toBe(202)
  expect(await runDueTriggers(db, triggerPolicy(catalog))).toBe(1)
  expect(await jobs()).toHaveLength(3)
})

it('links an IM group with live membership checks, explicit text and author ownership', async () => {
  const id = await project(),
    server = randomUUID(),
    room = randomUUID(),
    message = randomUUID(),
    second = randomUUID()
  const path = '/' + id + '/triggers'
  await db.execute(
    sql`insert into servers (id,name,owner_id,invite_code) values (${server},'Studio',${other},'invite')`,
  )
  await db.execute(sql`insert into members (user_id,server_id) values (${owner},${server})`)
  await db.execute(
    sql`insert into channels (id,server_id,name,is_private) values (${room},${server},'Review',true)`,
  )
  await db.execute(
    sql`insert into messages (id,channel_id,author_id,content) values (${message},${room},${owner},'edit'),(${second},${room},${other},'other')`,
  )
  const link = () => call(path, { kind: 'im', channelId: room })
  expect((await link()).status).toBe(404)
  expect(await (await call('/rooms')).json()).toEqual({ rooms: [] })
  await db.execute(sql`insert into channel_members (user_id,channel_id) values (${owner},${room})`)
  const { trigger } = (await (await link()).json()) as { trigger: { id: string } }
  expect((await link()).status).toBe(409)
  expect(await (await call('/rooms')).json()).toMatchObject({
    rooms: [{ serverName: 'Studio', channelName: 'Review', computerId: id }],
  })
  const delegate = (messageId: string, text: string) =>
    call(path + '/' + trigger.id + '/messages', { messageId, text })
  expect((await delegate(message, 'outdated')).status).toBe(409)
  expect((await delegate(second, 'other')).status).toBe(404)
  expect((await delegate(message, 'edit')).status).toBe(202)
  expect((await delegate(message, 'edit')).status).toBe(200)
  expect(await (await call('/' + id + '/turns')).json()).toMatchObject({
    turns: [{ origin: 'im', messageId: message, input: 'edit' }],
  })
  await db.execute(sql`delete from channel_members where user_id=${owner}`)
  expect((await delegate(message, 'edit')).status).toBe(404)
})

it('requires an application proof scoped to the approved protocol and honors revocation', async () => {
  const id = await project()
  const key = randomUUID().replaceAll('-', '').repeat(2)
  const path = '/' + id + '/applications'
  const request = (prefix: string) =>
    app.request('/applications/session', {
      headers: { Authorization: 'Bearer ' + prefix + key, Origin: 'null' },
    })
  expect((await request('application_')).status).toBe(202)
  const linked = await call(path, { challenge: applicationChallenge(key) })
  expect(linked.status).toBe(201)
  const grant = (await linked.json()) as { id: string }
  expect((await request('studio_')).status).toBe(401)
  expect((await call('/' + id + '/studio', { challenge: applicationChallenge(key) })).status).toBe(
    404,
  )
  expect((await app.request('/studio/session')).status).toBe(404)
  expect((await request('application_')).status).toBe(200)
  expect((await call(path + '/' + grant.id, undefined, owner, 'DELETE')).status).toBe(200)
  expect((await request('application_')).status).toBe(410)
})

it('pairs a sandboxed application, isolates history by grant, fences revocation and leaves work running', async () => {
  const id = await project(),
    second = await project(),
    path = '/' + id + '/applications'
  const key = randomUUID().replaceAll('-', '').repeat(2)
  const challenge = applicationChallenge(key)
  const application = (path: string, method = 'GET', data?: object, proof = key) =>
    app.request('/applications' + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Origin: 'null',
        Authorization: 'Bearer application_' + proof,
      },
      body: data ? JSON.stringify(data) : undefined,
    })
  const preflight = await application('/session', 'OPTIONS')
  expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe('*')
  expect(preflight.headers.get('Access-Control-Allow-Credentials')).toBeNull()
  expect((await application('/session')).status).toBe(202)
  expect((await call(path, { challenge }, other)).status).toBe(403)
  const linked = await call(path, { challenge })
  expect(linked.status).toBe(201)
  const session = (await linked.json()) as { id: string; code: string }
  expect(session.code).toBe(challenge.slice(0, 8).toUpperCase())
  expect((await call(path, { challenge })).status).toBe(200)
  expect((await call('/' + second + '/applications', { challenge })).status).toBe(409)
  const visible = await (await call(path)).text()
  expect(visible).not.toContain(challenge)
  expect(visible).not.toContain(key)
  expect((await application('/session', 'GET', undefined, challenge)).status).toBe(202)
  const privateTurn = (await (await send(id)).json()) as { turn: { id: string } }
  expect(await (await application('/session')).json()).toMatchObject({
    project: { name: 'Workspace', revision: 1 },
    turns: [],
  })
  expect((await application('/turns/' + privateTurn.turn.id + '/cancel', 'POST', {})).status).toBe(
    404,
  )
  const input = { text: 'brief', clientId: randomUUID(), revision: 1 }
  expect((await application('/turns', 'POST', input)).status).toBe(202)
  expect((await application('/turns', 'POST', input)).status).toBe(200)
  const state = (await (await application('/session')).json()) as {
    turns: { id: string; origin: string }[]
  }
  expect(state.turns).toEqual([expect.objectContaining({ origin: 'application', input: 'brief' })])
  expect((await application('/turns/' + state.turns[0]?.id + '/cancel', 'POST', {})).status).toBe(
    200,
  )
  expect((await application('/turns', 'POST', { ...input, clientId: randomUUID() })).status).toBe(
    202,
  )
  expect((await call(path + '/' + session.id, undefined, owner, 'DELETE')).status).toBe(200)
  expect((await application('/session')).status).toBe(410)
  expect((await application('/turns', 'POST', input)).status).toBe(410)
  expect((await call(path, { challenge })).status).toBe(409)
  expect(await (await call('/' + id + '/turns')).json()).toMatchObject({
    turns: [
      { origin: 'application', status: 'queued' },
      { origin: 'application', status: 'cancelled' },
      { origin: 'project', status: 'queued' },
    ],
  })
  const next = '2'.repeat(64)
  const otherSession = (await (
    await call(path, { challenge: applicationChallenge(next) })
  ).json()) as {
    id: string
  }
  expect(await (await application('/session', 'GET', undefined, next)).json()).toMatchObject({
    turns: [],
  })
  await db.execute(
    sql`update cloud_application_sessions set expires_at=now()-interval '1 second' where id=${otherSession.id}`,
  )
  expect((await application('/session', 'GET', undefined, next)).status).toBe(410)
})

it('never exposes Studio OpenCode on the old computer turn queue', async () => {
  const oc = {
    releaseId: 'oc',
    harnessId: 'ninoid-opencode',
    harnessVersion: '2.6.7',
    sdkVersion: '0.1.41',
    imageId: 'sha256:' + 'c'.repeat(64),
  }
  const model = 'openai/gpt-5.4-mini'
  const modelBaseUrl = 'https://shadow-agent.test:8443/v1'
  const apiKey = randomUUID()
  const saved = {
    release: process.env.SHADOW_AGENT_RELEASE,
    model: process.env.SHADOW_AGENT_MODEL,
    url: process.env.SHADOW_AGENT_MODEL_BASE_URL,
    key: process.env.SHADOW_AGENT_MODEL_KEY,
  }
  vi.stubEnv('SHADOW_AGENT_RELEASE', oc.releaseId)
  vi.stubEnv('SHADOW_AGENT_MODEL', model)
  vi.stubEnv('SHADOW_AGENT_MODEL_BASE_URL', modelBaseUrl)
  vi.stubEnv('SHADOW_AGENT_MODEL_KEY', apiKey)
  try {
    const releases = harnessCatalog(JSON.stringify([release, oc]))
    const server = new Hono()
    server.route(mount, createAgentRuntimeHandler(db, releases))
    server.route(
      '/computers',
      withDevices(
        db,
        createComputerControlHandler(db, owner + ',' + other, owner + ',' + other, releases),
      ),
    )
    const list = async (user = owner) => (await call('', undefined, user, 'GET', server)).json()
    expect(await list(other)).toMatchObject({ canAgent: false })
    expect(await list()).toMatchObject({ canAgent: false })
    const id = await project()
    expect((await call('/' + id + '/agent', { revision: 1 }, owner, 'PUT', server)).status).toBe(
      403,
    )
    expect(
      (
        await call(
          '/' + id + '/turns',
          { revision: 1, clientId: randomUUID(), text: 'denied' },
          owner,
          'POST',
          server,
        )
      ).status,
    ).toBe(403)
  } finally {
    vi.stubEnv('SHADOW_AGENT_RELEASE', saved.release)
    vi.stubEnv('SHADOW_AGENT_MODEL', saved.model)
    vi.stubEnv('SHADOW_AGENT_MODEL_BASE_URL', saved.url)
    vi.stubEnv('SHADOW_AGENT_MODEL_KEY', saved.key)
  }
})
