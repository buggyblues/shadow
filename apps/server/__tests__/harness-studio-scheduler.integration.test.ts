import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import * as schema from '../src/db/schema'
import { studioHostings } from '../src/db/schema/cloud-resources'
import { type HarnessDocker } from '../src/lib/harness-docker'
import { runtimeCredential } from '../src/lib/project-agent'
import * as bindings from '../src/lib/workload-binding'
import { recoverHosting } from '../src/modules/agents/services/harness-recovery.service'
import {
  advertise,
  offerKey,
  placeWorker,
  reconcileStudioGrants,
  renewLease,
} from '../src/modules/agents/services/harness-scheduler.service'
import { installComputeOwners } from './fixtures/compute-owners'

const ns = 'test_studio_schedule_' + randomUUID().replaceAll('-', '')
const client = postgres(
  process.env.DATABASE_URL ?? 'postgresql://shadow:shadow@127.0.0.1:5432/shadow',
  {
    connection: { search_path: ns },
    onnotice: () => {},
  },
)
const db = drizzle(client, { schema })
const userId = randomUUID()
const hostingId = randomUUID()
const computerId = randomUUID()
const model = 'openai/gpt-5.4-mini'
const release = {
  releaseId: 'studio-v1',
  harnessId: 'ninoid-opencode',
  harnessVersion: '2.6.7',
  sdkVersion: '0.1.41',
  imageId: 'sha256:' + 'a'.repeat(64),
}
const profile = { model, release, users: [userId] }
const botId = 'agent-' + 'a'.repeat(32)
const binding: bindings.Binding = {
  userId,
  hostingId,
  workspaceId: randomUUID(),
  revision: 1,
  releaseId: release.releaseId,
  imageId: release.imageId,
  url: 'https://studio.test',
  visibilityScope: 'project/one',
  project: 'one',
  agentId: botId,
  provider: 'opencode',
  model,
  modelBaseUrl: 'https://proxy.test/v1',
  network: 'shadow-ninoid-testing',
  apiKey: 'nm1_' + 'a'.repeat(64) + '_' + 'b'.repeat(64),
  agentToken: 'awaiting-placement',
}
const identity = bindings.volumeIdentity(binding)
const offers = { [offerKey(binding)]: identity }
const { hostings, hostingRevisions, harnessNodes: nodes, harnessLeases: leases } = schema
const tables = [
  'cloud_hostings',
  'cloud_hosting_revisions',
  'cloud_harness_nodes',
  'cloud_harness_leases',
  'cloud_studio_hostings',
  'cloud_harness_checkpoints',
  'cloud_workstations',
  'cloud_computer_drives',
  'cloud_compute_allocations',
  'cloud_computers',
  'cloud_access_nodes',
  'sandbox_snapshots',
]
beforeAll(async () => {
  await client.unsafe('create schema ' + ns)
  await installComputeOwners(client, userId)
  for (const name of tables)
    await client.unsafe(
      'create table ' + ns + '.' + name + ' (like public.' + name + ' including all)',
    )
  const contract = readFileSync(
    new URL('../src/db/migrations/0153_workload_contract.sql', import.meta.url),
    'utf8',
  )
  await client.unsafe(contract)
  await client.unsafe(
    readFileSync(new URL('../src/db/migrations/0154_native_profiles.sql', import.meta.url), 'utf8'),
  )
})
beforeEach(async () => {
  await client.unsafe('truncate ' + tables.map((name) => ns + '.' + name).join(','))
  await db
    .insert(hostings)
    .values({ id: hostingId, userId, desired: 'running', diskMiB: 512, name: 'fixture' })
  await db.insert(hostingRevisions).values({ hostingId, release, revision: 1 })
  await db.insert(studioHostings).values({
    userId,
    hostingId,
    computerId,
    projectId: 'one',
    botId,
    intent: randomUUID(),
    revision: 1,
    model,
    requestDigest: 'b'.repeat(64),
  })
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})
afterAll(async () => {
  await client.unsafe('drop schema if exists ' + ns + ' cascade')
  await client.end()
})
async function claim(daemon: string) {
  expect(await placeWorker(db, { daemon })).toBe(true)
  const [lease] = await db.select().from(leases).where(eq(leases.hostingId, hostingId))
  expect(lease?.daemon).toBe(daemon)
  if (!lease) throw Error('Missing placement')
  return lease
}
const expectedHash = (token: string) =>
  createHash('sha256')
    .update(runtimeCredential(token, computerId, hostingId))
    .digest('hex')
it('keeps workload receipts after revocation and rejects stale or unauthorized placements', async () => {
  const workspace = randomUUID()
  await client`insert into cloud_computers(id,user_id,public_id,workspace_id,request_key,request_digest)
    values(${computerId},${userId},'workload',${workspace},${randomUUID()},${'d'.repeat(64)})`
  await client`insert into sandbox_snapshots(user_id,workspace_id,revision,name,files)
    values(${userId},${workspace},1,'Desk','[]')`
  await client`insert into cloud_harness_nodes(daemon,slots,offers,expires_at,cpu,memory_mib,disk_mib,studio)
    values('local',1,'{}',now()+interval '1 hour',2,2048,512,${JSON.stringify(profile)}::text::jsonb)`
  const subject = 'agent-' + 'b'.repeat(32)
  for (const [driver, version] of [
    ['codex', '0.180.0'],
    ['claude', '2.1.358'],
  ] as const) {
    const other = {
      ...profile,
      release: {
        ...release,
        harnessId: `ninoid-${driver}`,
        harnessVersion: version,
        releaseId: driver,
      },
      model: driver === 'claude' ? 'anthropic/sonnet' : model,
    }
    await client`insert into cloud_harness_nodes(daemon,slots,offers,expires_at,cpu,memory_mib,disk_mib,studio)
      values(${driver},1,'{}',now()+interval '1 hour',2,2048,512,${JSON.stringify(other)}::text::jsonb)`
  }
  expect(await client`select * from workload_targets_v1(${userId})`).toHaveLength(1)
  expect(await client`select * from workload_targets_v2(${userId})`).toHaveLength(3)
  expect(await client`select * from workload_targets_v2(${randomUUID()})`).toHaveLength(0)
  async function create(actor: string, revision: number, access: string) {
    const [row] = await client`select workload_create_v1(${computerId},${actor},'one',${subject},
      ${randomUUID()},${revision},${model},${JSON.stringify(release)}::text::jsonb,${'e'.repeat(64)},${access}) as ok`
    return row?.ok
  }
  expect(await create(randomUUID(), 1, 'isolated')).toBe(false)
  expect(await create(userId, 2, 'isolated')).toBe(false)
  expect(await create(userId, 1, 'desktop')).toBe(false)
  expect(await create(userId, 1, 'isolated')).toBe(true)
  expect(await client`select * from workload_status_v1 where subject_id=${subject}`).toHaveLength(1)
  await client`update cloud_studio_hostings set revoked_at=now() where bot_id=${subject}`
  expect(await client`select * from workload_status_v1 where subject_id=${subject}`).toHaveLength(0)
  expect(
    await client`select * from workload_receipts_v1 where subject_id=${subject}
    and revoked_at is not null`,
  ).toHaveLength(1)
})
it('rejects unmatched node, owner, release or offer identity and rotates the digest on failover', async () => {
  const daemon = 'local'
  for (const invalid of [
    null,
    { ...profile, users: [randomUUID()] },
    { ...profile, release: { ...release, imageId: 'sha256:' + 'c'.repeat(64) } },
  ]) {
    await advertise(db, daemon, 1, offers, undefined, invalid)
    expect(await placeWorker(db, { daemon })).toBe(false)
  }
  await advertise(db, daemon, 1, offers, undefined, profile)
  const first = await claim(daemon)
  expect(first.studioCredentialHash).toBe(expectedHash(first.token))
  const renew = () => renewLease(db, daemon, hostingId, first.token)
  expect(await renew()).toBe(true)
  for (const invalid of [
    null,
    { ...profile, users: [] },
    { ...profile, release: { ...release, sdkVersion: '0.0.1' } },
  ]) {
    await advertise(db, daemon, 1, offers, undefined, invalid)
    expect(await renew()).toBe(false)
  }
  await advertise(db, daemon, 1, { [offerKey(binding)]: 'wrong-volume' }, undefined, profile)
  expect(await renew()).toBe(false)
  await advertise(db, daemon, 1, offers, undefined, profile)
  await db.update(nodes).set({ expiresAt: sql`clock_timestamp()-interval '1 second'` })
  expect(await renew()).toBe(false)
  await db.update(leases).set({ expiresAt: sql`clock_timestamp()-interval '1 second'` })
  await advertise(db, 'backup', 1, offers, undefined, profile)
  const second = await claim('backup')
  expect(second.studioCredentialHash).toBe(expectedHash(second.token))
  expect(second.studioCredentialHash).not.toBe(first.studioCredentialHash)
  expect(await renew()).toBe(false)
  await db.delete(studioHostings)
  expect(await renewLease(db, 'backup', hostingId, second.token)).toBe(false)
  await db.update(leases).set({ expiresAt: sql`clock_timestamp()-interval '1 second'` })
  expect(await placeWorker(db, { daemon: 'backup' })).toBe(false)
})

it('retains ordinary lease semantics and never issues a Studio credential without registration', async () => {
  await db.delete(studioHostings)
  await advertise(db, 'ordinary', 1, offers)
  const lease = await claim('ordinary')
  expect(lease.studioCredentialHash).toBeNull()
  expect(await renewLease(db, 'ordinary', hostingId, lease.token)).toBe(true)
})

it('cannot revive a lease that expires while waiting on the node announcement', async () => {
  const daemon = 'renewal-race'
  await advertise(db, daemon, 1, offers, undefined, profile)
  const lease = await claim(daemon)
  let renewed: Promise<boolean> | undefined
  await db.transaction(async (tx) => {
    await tx.select().from(nodes).where(eq(nodes.daemon, daemon)).for('update')
    await db.update(leases).set({ expiresAt: sql`clock_timestamp()+interval '250 milliseconds'` })
    renewed = renewLease(db, daemon, hostingId, lease.token)
    await tx.execute(sql`select pg_sleep(0.4)`)
  })
  expect(await renewed).toBe(false)
})

it('requires an approved Studio node during fenced checkpoint recovery and binds the new token', async () => {
  const source = 'old',
    daemon = 'target',
    ticket = randomUUID()
  const runtime: HarnessDocker = {
    daemon,
    inspect: vi.fn().mockResolvedValue(null),
    preflight: vi.fn().mockResolvedValue(undefined),
    start: vi.fn(),
    remove: vi.fn(),
    check: vi.fn(),
  }
  const bucket = 'test-studio-bucket'
  vi.stubEnv('SHADOW_WORKSPACE_BUCKET', bucket)
  await db.insert(schema.cloudComputers).values({
    id: computerId,
    userId,
    publicId: 'recover-test',
    requestKey: randomUUID(),
    requestDigest: 'a'.repeat(64),
    workspaceId: binding.workspaceId,
  })
  const studio = {
    ...binding,
    studio: true as const,
    computerId,
    computerAccess: 'isolated' as const,
  }
  const volume = bindings.volumeIdentity(studio)
  const studioOffers = { [offerKey(studio)]: volume }
  vi.spyOn(bindings, 'nodeBindings').mockResolvedValue([studio])
  await db.update(hostings).set({ daemon: source })
  await db.insert(schema.harnessCheckpoints).values({
    hostingId,
    userId,
    identity: volume,
    ticket,
    revision: 1,
    daemon: source,
    volume,
    manifest: { version: 1, bucket, entries: [] },
  })
  const recover = () =>
    recoverHosting(db, runtime, new Map([[release.releaseId, release]]), new Set([userId]), {
      hostingId,
      generation: 1,
      ticket,
      source,
      fenced: true,
    })
  await advertise(db, daemon, 1, studioOffers)
  await expect(recover()).rejects.toThrow('Target offline')
  await advertise(db, daemon, 1, studioOffers, undefined, profile)
  await expect(recover()).resolves.toMatchObject({ hostingId, target: daemon })
  const [lease] = await db.select().from(leases)
  if (!lease) throw Error('Missing recovery lease')
  expect(lease.studioCredentialHash).toBe(expectedHash(lease.token))
  expect(await renewLease(db, daemon, hostingId, lease.token)).toBe(true)
})

it('keeps active grants, fences revoked leases before reuse and does not resurrect a former grant', async () => {
  const bot = 'agent-' + 'a'.repeat(32)
  const daemon = 'studio-revocation'
  await db.insert(schema.cloudComputers).values({
    id: computerId,
    userId,
    publicId: 'grant-test',
    requestKey: randomUUID(),
    requestDigest: 'a'.repeat(64),
    workspaceId: randomUUID(),
    hostingId,
    seedRevision: 1,
  })
  // During setup an absent Studio installation must not discard placements.
  await reconcileStudioGrants(db)
  expect((await db.select().from(studioHostings))[0]?.revokedAt).toBeNull()
  await client`create table studio_service_access_v1 (project_key text,actor_id text,role text)`
  await client`create table studio_agent_registrations (project_id text,id text,payload jsonb)`
  await client`create view application_subjects_v1 as
    select project_id as resource_id,id as subject_id,payload #>> '{_actor,id}' as actor_id
    from studio_agent_registrations where payload->>'state'='registered'`
  try {
    await client`insert into studio_service_access_v1 values('one',${userId},'editor')`
    await client`insert into studio_agent_registrations values('one',${bot},${JSON.stringify({ state: 'registered', _actor: { id: userId } })}::jsonb)`
    await advertise(db, daemon, 1, offers, undefined, profile)
    const lease = await claim(daemon)
    await reconcileStudioGrants(db)
    expect((await db.select().from(studioHostings))[0]?.revokedAt).toBeNull()
    await client`update studio_service_access_v1 set role='viewer'`
    await reconcileStudioGrants(db)
    expect((await db.select().from(studioHostings))[0]?.revokedAt).toBeInstanceOf(Date)
    expect((await db.select().from(schema.cloudComputers))[0]?.hostingId).toBe(hostingId)
    expect((await db.select().from(hostings))[0]?.desired).toBe('stopped')
    await client`update studio_service_access_v1 set role='editor'`
    expect(await renewLease(db, daemon, hostingId, lease.token)).toBe(false)
    await client`update cloud_harness_leases set expires_at=clock_timestamp()-interval '1 second'`
    expect(await placeWorker(db, { daemon })).toBe(false)
    await reconcileStudioGrants(db)
    expect((await db.select().from(schema.cloudComputers))[0]).toMatchObject({
      hostingId: null,
      seedRevision: null,
    })
    expect((await db.select().from(studioHostings))[0]?.revokedAt).not.toBeNull()
    await db.update(hostings).set({ desired: 'running' })
    expect(await placeWorker(db, { daemon })).toBe(false)
  } finally {
    await client`drop view application_subjects_v1`
    await client`drop table studio_service_access_v1,studio_agent_registrations`
  }
})

it('revokes multi-Bot 0152 Studio hostings without legacy cloud_computers.hosting_id independently per Bot', async () => {
  const secondHostingId = randomUUID()
  const secondBotId = 'agent-' + 'b'.repeat(32)
  await db.insert(schema.cloudComputers).values({
    id: computerId,
    userId,
    publicId: 'multi-bot-grant-test',
    requestKey: randomUUID(),
    requestDigest: 'c'.repeat(64),
    workspaceId: binding.workspaceId,
    hostingId: null,
    seedRevision: null,
  })
  await db
    .insert(hostings)
    .values({ id: secondHostingId, userId, desired: 'running', diskMiB: 512, name: 'second' })
  await db.insert(hostingRevisions).values({ hostingId: secondHostingId, release, revision: 1 })
  await db.insert(studioHostings).values({
    userId,
    hostingId: secondHostingId,
    computerId,
    projectId: 'two',
    botId: secondBotId,
    computerAccess: 'workspace',
    intent: randomUUID(),
    revision: 1,
    model,
    requestDigest: 'd'.repeat(64),
  })
  await client`create table studio_service_access_v1 (project_key text,actor_id text,role text)`
  await client`create table studio_agent_registrations (project_id text,id text,payload jsonb)`
  await client`create view application_subjects_v1 as
    select project_id as resource_id,id as subject_id,payload #>> '{_actor,id}' as actor_id
    from studio_agent_registrations where payload->>'state'='registered'`
  try {
    await client`insert into studio_service_access_v1 values('one',${userId},'editor'),('two',${userId},'owner')`
    await client`insert into studio_agent_registrations values
      ('one',${botId},${JSON.stringify({ state: 'registered', _actor: { id: userId } })}::jsonb),
      ('two',${secondBotId},${JSON.stringify({ state: 'registered', _actor: { id: userId } })}::jsonb)`
    await reconcileStudioGrants(db)
    const active = await db.select().from(studioHostings)
    expect(active.every((row) => row.revokedAt === null)).toBe(true)

    // Revoke only project 'one' while project 'two' remains registered on the same computer.
    await client`update studio_service_access_v1 set role='viewer' where project_key='one'`
    await reconcileStudioGrants(db)

    const [firstStudio] = await db
      .select()
      .from(studioHostings)
      .where(eq(studioHostings.hostingId, hostingId))
    const [secondStudio] = await db
      .select()
      .from(studioHostings)
      .where(eq(studioHostings.hostingId, secondHostingId))
    const [firstHost] = await db.select().from(hostings).where(eq(hostings.id, hostingId))
    const [secondHost] = await db.select().from(hostings).where(eq(hostings.id, secondHostingId))
    expect(firstStudio?.revokedAt).toBeInstanceOf(Date)
    expect(firstHost?.desired).toBe('stopped')
    expect(secondStudio?.revokedAt).toBeNull()
    expect(secondHost?.desired).toBe('running')
  } finally {
    await client`drop view application_subjects_v1`
    await client`drop table studio_service_access_v1,studio_agent_registrations`
  }
})

it('drains only idle slots for pending native work and wakes only automatic sleepers', async () => {
  const daemon = 'shared'
  const other = randomUUID()
  const secondBot = 'agent-' + 'b'.repeat(32)
  const next = { ...binding, hostingId: other, agentId: secondBot, project: 'two' }
  await advertise(
    db,
    daemon,
    1,
    { ...offers, [offerKey(next)]: bindings.volumeIdentity(next) },
    undefined,
    profile,
  )
  await claim(daemon)
  await db
    .insert(hostings)
    .values({ id: other, userId, name: 'waiting', desired: 'running', diskMiB: 512 })
  await db.insert(hostingRevisions).values({ hostingId: other, revision: 1, release })
  await db.insert(studioHostings).values({
    userId,
    hostingId: other,
    computerId,
    projectId: 'two',
    botId: secondBot,
    intent: randomUUID(),
    revision: 1,
    model,
    requestDigest: 'd'.repeat(64),
  })
  await client.unsafe(`create table application_native_queue_v1(resource_id text,subject_id text,waiting bigint,busy boolean);
    create function native_authorized_v1(uuid) returns boolean language sql as $$ select true $$;`)
  try {
    await client`update cloud_hostings set phase='ready',heartbeat_at=clock_timestamp() where id=${hostingId}`
    await client`insert into application_native_queue_v1 values ('one',${botId},null,true),('two',${secondBot},7,false)`
    const place = () => placeWorker(db, { daemon })
    const observe = async () =>
      (await client`select desired,sleeping,phase from cloud_hostings where id=${hostingId}`)[0]
    expect(await place()).toBe(false)
    expect(await observe()).toMatchObject({ desired: 'running', sleeping: false })
    await client`delete from application_native_queue_v1 where resource_id='one'`
    expect(await place()).toBe(true)
    expect(await observe()).toMatchObject({
      desired: 'draining',
      phase: 'draining',
      sleeping: true,
    })
    expect(await place()).toBe(false)
    expect(await db.select().from(leases)).toHaveLength(1)
    const releaseSlot = async (id: string) => {
      await client`delete from cloud_harness_leases where hosting_id=${id}`
      await client`update cloud_hostings set phase='stopped',desired='stopped',daemon=null where id=${id}`
    }
    await releaseSlot(hostingId)
    expect(await place()).toBe(true)
    expect((await db.select().from(leases))[0]?.hostingId).toBe(other)
    await releaseSlot(other)
    // The operator-stopped second Bot must not wake even with pending work.
    expect(await place()).toBe(false)
    await client`insert into application_native_queue_v1 values('one',${botId},8,false)`
    await claim(daemon)
    expect(await observe()).toEqual({ desired: 'running', sleeping: false, phase: 'starting' })
  } finally {
    await client.unsafe(
      'drop table application_native_queue_v1;drop function native_authorized_v1(uuid)',
    )
  }
})
