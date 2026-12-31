import { createHash, randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import * as schema from '../src/db/schema'
import type { HarnessRelease } from '../src/lib/harness-contract'
import { managedBindings, runtimeCredential } from '../src/lib/project-agent'
import { deployment, nodeBindings, volumeIdentity } from '../src/lib/workload-binding'
import { advertise, offerKey } from '../src/modules/agents/services/harness-scheduler.service'
import {
  computerSeeds,
  resources,
  studioComputerBusy,
} from '../src/modules/compute/services/computer-control.service'
import { enqueueTurn } from '../src/modules/projects/services/project-agent.service'
import { installComputeOwners, seedTestDevices } from './fixtures/compute-owners'

process.env.JWT_SECRET ??= 'test-studio-control-secret-'.repeat(2)
const { createComputerControlHandler } = await import(
  '../src/modules/compute/routes/computer-control.handler'
)
const { deviceToken, withDevices } = await import('./fixtures/compute-auth')

const ns = 'test_studio_control_' + randomUUID().replaceAll('-', '')
const client = postgres(
  process.env.DATABASE_URL ?? 'postgresql://shadow:shadow@127.0.0.1:5432/shadow',
  {
    connection: { search_path: ns },
    onnotice: () => {},
  },
)
const db = drizzle(client, { schema })
const userId = randomUUID()
const opencodeRelease: HarnessRelease = {
  releaseId: 'studio-opencode-v1',
  harnessId: 'ninoid-opencode',
  harnessVersion: '2.6.7',
  sdkVersion: '0.1.41',
  imageId: 'sha256:' + 'a'.repeat(64),
}
const legacyRelease: HarnessRelease = {
  releaseId: 'legacy-deepseek-v1',
  harnessId: 'ninoid-deepseek',
  harnessVersion: '0.3.0-rc.4',
  sdkVersion: '0.1.41',
  imageId: 'sha256:' + 'b'.repeat(64),
}
const model = 'openai/gpt-5.4-mini'
const tables = [
  'cloud_computers',
  'cloud_workstations',
  'cloud_computer_drives',
  'cloud_retired_drives',
  'cloud_drive_plans',
  'cloud_access_nodes',
  'cloud_hostings',
  'cloud_hosting_revisions',
  'cloud_harness_nodes',
  'cloud_harness_leases',
  'cloud_harness_checkpoints',
  'cloud_studio_hostings',
  'cloud_application_sessions',
  'cloud_agent_turns',
  'cloud_agent_triggers',
  'cloud_sandbox_jobs',
  'sandbox_snapshots',
  'workspace_usage',
  'workspace_object_refs',
  'cloud_compute_allocations',
]

beforeAll(async () => {
  await client.unsafe('create schema ' + ns)
  await installComputeOwners(client, userId)
  for (const name of tables)
    await client.unsafe(
      'create table ' + ns + '.' + name + ' (like public.' + name + ' including all)',
    )
  await client.unsafe(`
    ALTER TABLE cloud_computer_drives ADD FOREIGN KEY(computer_id) REFERENCES cloud_workstations(computer_id) ON DELETE CASCADE;
    CREATE TRIGGER drive_no_reset BEFORE UPDATE OF pending ON cloud_computer_drives
      FOR EACH ROW EXECUTE FUNCTION public.drive_no_reset();
    CREATE TRIGGER drive_login_consent BEFORE UPDATE OF retain_home ON cloud_workstations
      FOR EACH ROW EXECUTE FUNCTION public.drive_login_consent();
    CREATE TRIGGER retire_computer_drive AFTER DELETE ON cloud_computer_drives
      FOR EACH ROW EXECUTE FUNCTION public.retire_computer_drive();
  `)
})

beforeEach(async () => {
  await client.unsafe('truncate ' + tables.map((name) => ns + '.' + name).join(','))
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

afterAll(async () => {
  await client.unsafe('drop schema if exists ' + ns + ' cascade')
  await client.end()
})

async function createComputer(opts?: { withWorkstation?: boolean }) {
  const computerId = randomUUID()
  const workspaceId = randomUUID()
  await db.insert(schema.sandboxSnapshots).values({
    workspaceId,
    userId,
    name: 'Studio Box',
    revision: 1,
    manifest: { version: 1, bucket: 'test-bucket', entries: [] },
    files: null,
  })
  await db.insert(schema.cloudComputers).values({
    id: computerId,
    userId,
    publicId: 'managed-' + computerId,
    workspaceId,
    requestKey: randomUUID(),
    requestDigest: 'a'.repeat(64),
  })
  if (opts?.withWorkstation) {
    await db.insert(schema.workstations).values({
      computerId,
      generation: 1,
      desired: 'stopped',
      phase: 'stopped',
      cpu: 1,
      memoryMiB: 1536,
      diskMiB: 512,
      idleMinutes: 30,
    })
  }
  return { computerId, workspaceId }
}

async function addStudioBot(opts: {
  computerId: string
  workspaceId: string
  projectId: string
  botId: string
  computerAccess: 'isolated' | 'workspace' | 'desktop'
  ready?: boolean
  revoked?: boolean
  daemon?: string | null
  desired?: 'running' | 'draining' | 'stopped'
  phase?: 'starting' | 'ready' | 'draining' | 'stopped' | 'failed'
  withLease?: boolean
}) {
  const hostingId = randomUUID()
  const daemon = opts.daemon === undefined ? (opts.ready ? 'node-1' : null) : opts.daemon
  const desired = opts.desired ?? (opts.revoked ? 'stopped' : 'running')
  const phase = opts.phase ?? (opts.ready ? 'ready' : opts.revoked ? 'stopped' : 'starting')
  await db.insert(schema.hostings).values({
    id: hostingId,
    userId,
    name: 'Studio Box',
    cpu: 1,
    memoryMiB: 1536,
    diskMiB: 512,
    idleMinutes: 0,
    desired,
    phase,
    daemon,
    observedGeneration: opts.ready ? 1 : null,
    observedRevision: opts.ready ? 1 : null,
    heartbeatAt: opts.ready ? new Date() : null,
  })
  await db.insert(schema.hostingRevisions).values({
    hostingId,
    revision: 1,
    release: opencodeRelease,
  })
  await db.insert(schema.studioHostings).values({
    computerId: opts.computerId,
    hostingId,
    userId,
    projectId: opts.projectId,
    botId: opts.botId,
    computerAccess: opts.computerAccess,
    intent: randomUUID(),
    revision: 1,
    model,
    requestDigest: createHash('sha256').update(hostingId).digest('hex'),
    revokedAt: opts.revoked ? new Date() : null,
  })
  const binding = {
    hostingId,
    userId,
    workspaceId: opts.workspaceId,
    revision: 1,
    releaseId: opencodeRelease.releaseId,
    imageId: opencodeRelease.imageId,
    url: 'https://studio.test',
    studio: true as const,
    computerId: opts.computerId,
    computerAccess: opts.computerAccess,
    visibilityScope: 'project/' + opts.projectId,
    project: opts.projectId,
    agentId: opts.botId,
    provider: 'opencode' as const,
    model,
    modelBaseUrl: 'https://proxy.test/v1',
    network: 'shadow-ninoid-testing',
    apiKey: 'fixture-key'.repeat(4),
    agentToken: 'awaiting-placement',
  }
  const identity = volumeIdentity(binding)
  if (opts.ready || opts.withLease) {
    const token = randomUUID()
    const hash = createHash('sha256')
      .update(runtimeCredential(token, opts.computerId, hostingId))
      .digest('hex')
    await db.insert(schema.harnessLeases).values({
      hostingId,
      daemon: daemon ?? 'node-1',
      token,
      identity,
      studioCredentialHash: hash,
      expiresAt: new Date(Date.now() + 30_000),
    })
  }
  return { hostingId, binding, identity, key: offerKey(binding) }
}

it('exposes per-Bot studioBots[] with independent readiness in resources() and GET /api/cloud/computers', async () => {
  const empty = await createComputer()
  const shared = await createComputer({ withWorkstation: true })
  const bot1 = 'agent-' + '1'.repeat(32)
  const bot2 = 'agent-' + '2'.repeat(32)
  const bot3 = 'agent-' + '3'.repeat(32)
  const readyBot = await addStudioBot({
    computerId: shared.computerId,
    workspaceId: shared.workspaceId,
    projectId: 'P_01',
    botId: bot1,
    computerAccess: 'workspace',
    ready: true,
  })
  const startingBot = await addStudioBot({
    computerId: shared.computerId,
    workspaceId: shared.workspaceId,
    projectId: 'P_02',
    botId: bot2,
    computerAccess: 'desktop',
    ready: false,
  })
  await addStudioBot({
    computerId: shared.computerId,
    workspaceId: shared.workspaceId,
    projectId: 'P_03',
    botId: bot3,
    computerAccess: 'isolated',
    revoked: true,
  })
  await advertise(
    db,
    'node-1',
    4,
    { [readyBot.key]: readyBot.identity, [startingBot.key]: startingBot.identity },
    { cpu: 8, memoryMiB: 16384, diskMiB: 8192 },
    { release: opencodeRelease, model, users: [userId] },
  )

  // Missing projections must not disclose previously registered Bot IDs.
  const visible = async () =>
    (await resources(db, userId, true)).computers.find((c) => c.id === shared.computerId)
      ?.studioBots
  expect(await visible()).toEqual([])
  await client`create table studio_service_access_v1(project_key text, actor_id text, role text)`
  await client`create table application_subjects_v1(resource_id text, subject_id text, actor_id text)`
  try {
    await client`insert into studio_service_access_v1 values ('P_01',${userId},'owner'),('P_02',${userId},'editor'),('P_03',${userId},'owner')`
    await client`insert into application_subjects_v1 values ('P_01',${bot1},${userId}),('P_02',${bot2},${userId}),('P_03',${bot3},${userId})`
    const control = withDevices(
      db,
      createComputerControlHandler(
        db,
        userId,
        userId,
        new Map([
          [opencodeRelease.releaseId, opencodeRelease],
          [legacyRelease.releaseId, legacyRelease],
        ]),
      ),
    )
    const res = await control.request('/', {
      headers: { Authorization: 'Bearer ' + deviceToken(userId) },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      computers: Array<{
        id: string
        hosting: unknown
        studioBots: Array<{
          projectId: string
          botId: string
          computerAccess: string
          ready: boolean
        }>
      }>
    }
    const byId = new Map(body.computers.map((c) => [c.id, c]))
    expect(byId.get(empty.computerId)?.studioBots).toEqual([])
    expect(byId.get(shared.computerId)?.hosting).toBeNull()
    expect(byId.get(shared.computerId)?.studioBots).toEqual([
      { projectId: 'P_01', botId: bot1, computerAccess: 'workspace', ready: true },
      { projectId: 'P_02', botId: bot2, computerAccess: 'desktop', ready: false },
    ])

    // Without canHost permission, ready must always be false.
    const noHostView = await resources(db, userId, false)
    const sharedNoHost = noHostView.computers.find((c) => c.id === shared.computerId)
    expect(sharedNoHost?.studioBots).toEqual([
      { projectId: 'P_01', botId: bot1, computerAccess: 'workspace', ready: false },
      { projectId: 'P_02', botId: bot2, computerAccess: 'desktop', ready: false },
    ])

    // Stale heartbeat flips ready to false for that Bot.
    await db
      .update(schema.hostings)
      .set({ heartbeatAt: new Date(Date.now() - 60_000) })
      .where(eq(schema.hostings.id, readyBot.hostingId))
    const staleView = await resources(db, userId, true)
    expect(staleView.computers.find((c) => c.id === shared.computerId)?.studioBots[0]?.ready).toBe(
      false,
    )
    await client`update studio_service_access_v1 set role='viewer' where project_key='P_01'`
    expect(await visible()).toEqual([
      { projectId: 'P_02', botId: bot2, computerAccess: 'desktop', ready: false },
    ])
    await client`delete from application_subjects_v1 where subject_id=${bot2}`
    expect(await visible()).toEqual([])
  } finally {
    await client`drop table application_subjects_v1,studio_service_access_v1`
  }
})

it('blocks legacy hosting, destroy, and enqueueTurn while Studio hostings are active or draining, then allows them once stopped', async () => {
  const { computerId, workspaceId } = await createComputer({ withWorkstation: true })
  const botId = 'agent-' + '4'.repeat(32)
  const bot = await addStudioBot({
    computerId,
    workspaceId,
    projectId: 'P_01',
    botId,
    computerAccess: 'desktop',
    ready: true,
    withLease: true,
  })
  const control = withDevices(
    db,
    createComputerControlHandler(
      db,
      userId,
      userId,
      new Map([[legacyRelease.releaseId, legacyRelease]]),
    ),
  )
  const headers = {
    Authorization: 'Bearer ' + deviceToken(userId),
    'Content-Type': 'application/json',
  }

  // Active 0152 Studio Bot blocks PUT /:id/hosting, destroy, and enqueueTurn.
  expect(await studioComputerBusy(db, computerId, null)).toBe(true)
  const putActive = await control.request(`/${computerId}/hosting`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ releaseId: legacyRelease.releaseId, revision: 1 }),
  })
  expect(putActive.status).toBe(409)
  expect(await putActive.json()).toEqual({ error: 'project_agent_managed' })

  const destroyActive = await control.request(`/${computerId}/actions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'destroy', generation: 1 }),
  })
  expect(destroyActive.status).toBe(409)
  expect(await destroyActive.json()).toEqual({ error: 'project_agent_managed' })

  const turnActive = await db.transaction((tx) =>
    enqueueTurn(tx, userId, computerId, legacyRelease, 1),
  )
  expect(turnActive).toEqual({ error: 'hosting_in_use' })

  // Legacy application/studio session approval must also be rejected while Studio Bots occupy the computer.
  vi.stubEnv('SHADOW_AGENT_RELEASE', legacyRelease.releaseId)
  vi.stubEnv('SHADOW_SANDBOX_CODE_USERS', userId)
  vi.stubEnv('SHADOW_WORKSPACE_BUCKET', 'test-bucket')
  const controlWithAgent = withDevices(
    db,
    createComputerControlHandler(
      db,
      userId,
      userId,
      new Map([[legacyRelease.releaseId, legacyRelease]]),
    ),
  )
  const appApprove = await controlWithAgent.request(`/${computerId}/applications`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ challenge: 'a'.repeat(64) }),
  })
  expect(appApprove.status).toBe(409)
  expect(await appApprove.json()).toEqual({ error: 'hosting_in_use' })

  // Revoked but still draining / leased continues to block.
  await db
    .update(schema.studioHostings)
    .set({ revokedAt: new Date() })
    .where(eq(schema.studioHostings.hostingId, bot.hostingId))
  await db
    .update(schema.hostings)
    .set({ desired: 'stopped', phase: 'draining' })
    .where(eq(schema.hostings.id, bot.hostingId))
  expect(await studioComputerBusy(db, computerId, null)).toBe(true)
  const destroyDraining = await control.request(`/${computerId}/actions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'destroy', generation: 1 }),
  })
  expect(destroyDraining.status).toBe(409)
  expect(await destroyDraining.json()).toEqual({ error: 'project_agent_managed' })

  // Once stopped, daemon-cleared, and lease removed, computer is free again.
  await db.delete(schema.harnessLeases).where(eq(schema.harnessLeases.hostingId, bot.hostingId))
  await db
    .update(schema.hostings)
    .set({ desired: 'stopped', phase: 'stopped', daemon: null })
    .where(eq(schema.hostings.id, bot.hostingId))
  expect(await studioComputerBusy(db, computerId, null)).toBe(false)

  const destroyAllowed = await control.request(`/${computerId}/actions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'destroy', generation: 1 }),
  })
  expect(destroyAllowed.status).toBe(200)
})

it('propagates computerId and computerAccess through managedBindings, nodeBindings, computerSeeds, and deployment config', async () => {
  vi.stubEnv('SHADOW_AGENT_RELEASE', opencodeRelease.releaseId)
  vi.stubEnv('SHADOW_AGENT_ORIGIN', 'https://studio.test')
  vi.stubEnv('SHADOW_AGENT_NETWORK', 'shadow-ninoid-testing')
  vi.stubEnv('SHADOW_AGENT_MODEL', model)
  vi.stubEnv('SHADOW_AGENT_MODEL_BASE_URL', 'https://proxy.test/v1')
  vi.stubEnv('SHADOW_NATIVE_MODEL_SIGNING_KEY', 'b'.repeat(64))
  vi.stubEnv('SHADOW_NINOID_BINDINGS_FILE', undefined)
  vi.stubEnv('SHADOW_WORKSPACE_BUCKET', 'test-bucket')

  const { computerId, workspaceId } = await createComputer({ withWorkstation: true })
  const botId = 'agent-' + '5'.repeat(32)
  const bot = await addStudioBot({
    computerId,
    workspaceId,
    projectId: 'P_09',
    botId,
    computerAccess: 'desktop',
    ready: true,
    withLease: true,
  })
  await client`create table studio_service_access_v1 (project_key text,actor_id text,role text)`
  await client`create table studio_agent_registrations (project_id text,id text,payload jsonb)`
  await client`create view application_subjects_v1 as
    select project_id as resource_id,id as subject_id,payload #>> '{_actor,id}' as actor_id
    from studio_agent_registrations where payload->>'state'='registered'`
  try {
    await client`insert into studio_service_access_v1 values('P_09',${userId},'owner')`
    await client`insert into studio_agent_registrations values('P_09',${botId},${JSON.stringify({ state: 'registered', _actor: { id: userId } })}::jsonb)`

    // A release name alone cannot authorize a node to run a Studio Bot.
    vi.stubEnv('SHADOW_HARNESS_RELEASES', '[]')
    expect(await managedBindings(db, bot.hostingId)).toEqual([])
    vi.stubEnv(
      'SHADOW_HARNESS_RELEASES',
      JSON.stringify([{ ...opencodeRelease, imageId: legacyRelease.imageId }]),
    )
    expect(await nodeBindings(db, bot.hostingId)).toEqual([])
    vi.stubEnv('SHADOW_HARNESS_RELEASES', JSON.stringify([opencodeRelease]))
    const managed = await managedBindings(db, bot.hostingId)
    expect(managed).toHaveLength(1)
    expect(managed[0]).toMatchObject({
      studio: true,
      computerId,
      computerAccess: 'desktop',
      project: 'P_09',
      agentId: botId,
    })

    const parsed = await nodeBindings(db, bot.hostingId)
    expect(parsed).toHaveLength(1)
    expect(parsed[0]).toMatchObject({
      studio: true,
      computerId,
      computerAccess: 'desktop',
    })

    const matches = await computerSeeds(db, [bot.hostingId])
    expect(matches(parsed[0]!)).toBe(true)
    expect(matches({ ...parsed[0]!, computerAccess: 'workspace' })).toBe(false)
    expect(matches({ ...parsed[0]!, computerId: randomUUID() })).toBe(false)

    // Verify deployment() emits computerId and computerAccess in bootstrap header config.
    const [lease] = await db
      .select()
      .from(schema.harnessLeases)
      .where(eq(schema.harnessLeases.hostingId, bot.hostingId))
    const chunks: Buffer[] = []
    for await (const part of deployment(db, parsed[0]!, false, lease!.token)) chunks.push(part)
    const payload = Buffer.concat(chunks).toString('utf8')
    const header = JSON.parse(payload.slice(0, payload.indexOf('\n'))) as {
      config: { studio?: boolean; computerId?: string; computerAccess?: string }
    }
    expect(header.config).toMatchObject({
      studio: true,
      computerId,
      computerAccess: 'desktop',
    })
    await client`delete from studio_service_access_v1 where actor_id=${userId}`
    expect(await nodeBindings(db, bot.hostingId)).toEqual([])
  } finally {
    await client`drop view application_subjects_v1`
    await client`drop table studio_service_access_v1,studio_agent_registrations`
  }
})

it('routes POST /:id/tools directly to the worker tool handler before user JWT auth and 32 KiB body limit', async () => {
  const { computerId } = await createComputer({ withWorkstation: true })
  const control = withDevices(db, createComputerControlHandler(db, userId, userId, new Map()))
  const largePayload = JSON.stringify({
    op: 'write',
    path: 'note.txt',
    data: Buffer.alloc(40_000, 0x61).toString('base64'),
    turnId: randomUUID(),
    claimId: randomUUID(),
    generation: 1,
  })
  const toolRes = await control.request(`/${computerId}/tools`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + 'f'.repeat(64),
      'Content-Type': 'application/json',
    },
    body: largePayload,
  })
  // Reached createComputerToolHandler (passed 1.6 MiB limit, rejected unleased Bearer with 401).
  expect(toolRes.status).toBe(401)
  expect(await toolRes.json()).toEqual({ error: 'unauthorized' })

  // Regular control routes still enforce user JWT authMiddleware.
  const listRes = await control.request('/', {
    headers: { Authorization: 'Bearer ' + 'f'.repeat(64) },
  })
  expect(listRes.status).toBe(401)
})

it('isolates private drive usage, requires renewed login consent and preserves the workspace after confirmed removal', async () => {
  const { computerId, workspaceId } = await createComputer({ withWorkstation: true })
  const disk = randomUUID(),
    other = randomUUID()
  await seedTestDevices(client, other)
  const control = withDevices(
    db,
    createComputerControlHandler(db, userId + ',' + other, userId, new Map()),
  )
  const headers = (actor = userId) => ({
    Authorization: 'Bearer ' + deviceToken(actor),
    'Content-Type': 'application/json',
  })
  async function list(actor = userId) {
    const res = await control.request('/', { headers: headers(actor) })
    expect(res.status).toBe(200)
    return (await res.json()).computers
  }
  const destroy = (args: Record<string, unknown> = {}, actor = userId) =>
    control.request('/' + computerId + '/actions', {
      method: 'POST',
      headers: headers(actor),
      body: JSON.stringify({ action: 'destroy', generation: 1, ...args }),
    })
  await client`update cloud_workstations set retain_home=true where computer_id=${computerId}`
  expect((await list())[0].runtime).not.toHaveProperty('drive')
  await client`update cloud_workstations set private_drive_id=${disk} where computer_id=${computerId}`
  await client`insert into cloud_computer_drives(computer_id,user_id,workspace_id,disk_id,daemon,capacity_mib,max_entries,logical_bytes,wrapped_key)
    values (${computerId},${userId},${other},${disk},'node-local',64,1024,42,repeat('x',80))`
  expect((await list())[0].runtime).not.toHaveProperty('drive')
  await client`update cloud_computer_drives set workspace_id=${workspaceId} where disk_id=${disk}`
  expect(await list(other)).toEqual([])
  expect((await list())[0].runtime.drive).toEqual({
    capacityMiB: 64,
    pending: false,
    usedBytes: 42,
    maxEntries: 1024,
    entries: 1,
    savedAt: null,
    extendedLogins: false,
  })
  await client`update cloud_workstations set retain_home=true where computer_id=${computerId}`
  expect((await list())[0].runtime.drive.extendedLogins).toBe(true)
  expect((await destroy({ deleteDrive: true }, other)).status).toBe(404)
  const denied = await destroy()
  expect(denied.status).toBe(409)
  expect(await denied.json()).toEqual({ error: 'drive_confirmation_required' })
  expect((await destroy({ deleteDrive: true })).status).toBe(200)
  expect(await client`select 1 from cloud_computer_drives`).toHaveLength(0)
  expect(await client`select disk_id,daemon from cloud_retired_drives`).toEqual([
    { disk_id: disk, daemon: 'node-local' },
  ])
  expect(
    await client`select workspace_id from sandbox_snapshots where workspace_id=${workspaceId}`,
  ).toHaveLength(1)
  expect((await destroy({ deleteDrive: true })).status).toBe(410)
})

it('commits personal computer reservations once with the owner limit and node budget', async () => {
  vi.stubEnv('SHADOW_SANDBOX_CODE_USERS', userId)
  vi.stubEnv('SHADOW_ACCESS_USERS', userId)
  vi.stubEnv('SHADOW_WORKSPACE_BUCKET', 'test-bucket')
  const daemon = 'node-reserved'
  vi.stubEnv('SHADOW_ACCESS_ROUTES', JSON.stringify({ [daemon]: 'ws://127.0.0.1:53957/access' }))
  const control = withDevices(db, createComputerControlHandler(db, userId, userId, new Map()))
  const token = deviceToken(userId)
  const headers = { Authorization: 'Bearer ' + token, 'content-type': 'application/json' }
  const requests = await Promise.all(
    [1, 2].map(async () => {
      const workspaceId = randomUUID(),
        requestKey = randomUUID()
      await db.insert(schema.sandboxSnapshots).values({
        workspaceId,
        userId,
        name: 'Reserved',
        revision: 1,
        manifest: { version: 1, bucket: 'test-bucket', entries: [] },
        files: null,
      })
      return () =>
        control.request('/', {
          method: 'POST',
          headers: { ...headers, 'Idempotency-Key': requestKey },
          body: JSON.stringify({ workspaceId, launch: true }),
        })
    }),
  )
  await client`insert into cloud_drive_plans values(${userId},64,4096,1)`
  const unavailable = await requests[0]!()
  expect(unavailable.status).toBe(409)
  expect(await unavailable.json()).toEqual({ error: 'drive_unavailable' })
  expect(await client`select id from cloud_computers`).toHaveLength(0)
  await db.insert(schema.accessNodes).values({
    daemon,
    usersAllowed: [userId],
    slots: 4,
    cpu: 8,
    memoryMiB: 65536,
    diskMiB: 65536,
    driveBudgetMiB: 512,
    driveFreeMiB: 4096,
    expiresAt: new Date(Date.now() + 60000),
  })
  const replies = await Promise.all(requests.map((fn) => fn()))
  expect(replies.map((r) => r.status).sort()).toEqual([201, 409])
  const idx = replies.findIndex((r) => r.status === 201)
  const winner = await replies[idx]!.json()
  expect(await replies[1 - idx]!.json()).toEqual({ error: 'drive_limit' })
  expect(await (await requests[idx]!()).json()).toEqual(winner)
  await client`update cloud_drive_plans set max_drives=2 where user_id=${userId}`
  expect(await (await requests[1 - idx]!()).json()).toEqual({ error: 'drive_unavailable' })
  expect(await client`select id from cloud_computers`).toEqual([{ id: winner.id }])
  expect(
    await client`select w.computer_id,d.pending,d.wrapped_key from cloud_workstations w left join cloud_computer_drives d on d.disk_id=w.private_drive_id`,
  ).toEqual([{ computer_id: winner.id, pending: true, wrapped_key: null }])
  const view = await (await control.request('/', { headers })).json()
  expect(view.computers[0].runtime.drive).toMatchObject({ pending: true, capacityMiB: 64 })
  expect(JSON.stringify(view.computers[0].runtime.drive)).not.toContain(daemon)
  await client`update cloud_computer_drives set pending=false,wrapped_key=repeat('a',80) where computer_id=${winner.id}`
  await expect(
    client`update cloud_computer_drives set pending=true,wrapped_key=null where computer_id=${winner.id}`,
  ).rejects.toThrow('Cannot reinitialize')
})
