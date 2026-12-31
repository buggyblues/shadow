import { installComputeOwners } from './fixtures/compute-owners'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { drizzle } from 'drizzle-orm/postgres-js'
import { Hono } from 'hono'
import postgres from 'postgres'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import * as schema from '../src/db/schema'
import { studioBotControl } from '../src/modules/agents/routes/studio-bot-control.handler'
import { type HarnessRelease } from '../src/lib/harness-contract'
import {
  advertise,
  nativeMeterReady,
  reconcileStudioGrants,
  placeWorker,
  renewLease,
} from '../src/modules/agents/services/harness-scheduler.service'

const ns = 'native_' + randomUUID().replaceAll('-', '')
const pg = postgres(
  process.env.DATABASE_URL ?? 'postgresql://shadow:shadow@127.0.0.1:5432/shadow',
  {
    connection: { search_path: ns },
    onnotice: () => {},
  },
)
const db = drizzle(pg, { schema })
const agent = 'agent-' + randomUUID().replaceAll('-', '')
const machine = randomUUID(),
  user = randomUUID(),
  workspace = randomUUID(),
  sessionId = randomUUID()
const op = randomUUID(),
  claim = randomUUID(),
  sender = randomUUID()
const model = 'openai/qa'
const current: HarnessRelease = {
  releaseId: 'r1',
  harnessId: 'ninoid-opencode',
  harnessVersion: '2.6.7',
  sdkVersion: '0.1.41',
  imageId: 'sha256:' + 'a'.repeat(64),
}
const upgrade = { ...current, releaseId: 'r2', imageId: 'sha256:' + 'b'.repeat(64) }
const alternate = {
  ...current,
  releaseId: 'codex',
  harnessId: 'ninoid-codex',
  harnessVersion: '0.180.0',
  imageId: 'sha256:' + 'c'.repeat(64),
}
const catalog = new Map([current, upgrade, alternate].map((x) => [x.releaseId, x]))
const daemon = 'node'
const profile = {
  release: current,
  model,
  users: [user],
  rollouts: [alternate, upgrade],
  drivers: ['codex'],
}
const tables = [
  'cloud_hostings',
  'cloud_hosting_revisions',
  'cloud_hosting_operations',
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
const projections = [
  'application_projects_v1',
  'studio_service_access_v1',
  'application_subjects_v1',
  'application_model_claims_v1',
  'platform_account_sessions',
  'application_native_access_v1',
  'application_native_queue_v1',
]
let host: string

beforeAll(async () => {
  await pg.unsafe('create schema ' + ns)
  await installComputeOwners(pg, user, sender)
  for (const t of tables)
    await pg.unsafe('create table ' + ns + '.' + t + ' (like public.' + t + ' including all)')
  await pg.unsafe(`
   create table platform_account_sessions(id uuid,actor_id uuid,expires_at timestamptz);
   create table application_projects_v1(id text,space_id text);
   create table studio_service_access_v1(project_key text,actor_id text,role text);
   create table application_subjects_v1(resource_id text,subject_id text,actor_id text);
   create table application_native_queue_v1(resource_id text,subject_id text,waiting bigint,busy boolean);
   create table application_native_access_v1(resource_id text, subject_id text, actor_id text, model text);
   create view application_native_material_v1 as select *,'deepseek'::text as vendor,'id'::text as credential_id,
     actor_id as principal,'ninoid.model-providers:deepseek'::text as provider_id,'openai-compatible'::text as protocol,
     'https://api.deepseek.com/v1'::text as endpoint,'opaque'::text as sealed from application_native_access_v1;
   create table application_model_claims_v1(resource_id text,subject_id text,actor_id text,operation_id uuid,claim_id uuid,generation int)`)
  for (const tag of [
    '0153_workload_contract',
    '0154_native_profiles',
    '0158_native_bot_usage',
    '0160_native_connections',
    '0161_native_lease_lookup',
    '0162_native_subject_scope',
    '0163_private_workstation_grants',
    '0164_native_pending',
    '0165_native_reauthorization',
    '0197_native_account_admission',
  ]) {
    await pg.unsafe(
      readFileSync(new URL('../src/db/migrations/' + tag + '.sql', import.meta.url), 'utf8'),
    )
  }
})
afterAll(async () => {
  await pg.unsafe('drop schema if exists ' + ns + ' cascade')
  await pg.end()
})
beforeEach(async () => {
  await pg.unsafe(
    'truncate ' +
      [
        ...tables,
        ...projections,
        'cloud_native_prices',
        'cloud_native_requests',
        'cloud_native_intervals',
      ]
        .map((t) => ns + '.' + t)
        .join(','),
  )
  await pg`insert into application_projects_v1 values('project',null)`
  await pg`insert into platform_account_sessions values(${sessionId},${user},now()+interval '1 hour')`
  await pg`insert into studio_service_access_v1 values('project',${user},'editor'),('project',${sender},'owner')`
  await pg`insert into application_subjects_v1 values('project',${agent},${user})`
  await pg`insert into application_model_claims_v1 values('project',${agent},${sender},${op},${claim},2)`
  await pg`insert into application_native_access_v1 values('project',${agent},${user},${model})`
  await pg`insert into cloud_computers(id,user_id,workspace_id,public_id,request_key,request_digest)
 values(${machine},${user},${workspace},'test',${randomUUID()},${'d'.repeat(64)})`
  await pg`insert into sandbox_snapshots(user_id,workspace_id,revision,name,files) values(${user},${workspace},1,'Linux','[]')`
  await pg`insert into cloud_native_prices(model,slot_micros_hour,input_micros,output_micros,max_tokens,model_budget_micros)
 values(${model},3600000,2,5,128,800)`
  await advertise(db, daemon, 1, {}, undefined, profile)
  const [row] =
    await pg`select workload_create_v1(${machine},${user},'project',${agent},${randomUUID()},1,${model},${JSON.stringify(current)}::text::jsonb,${'e'.repeat(64)},'isolated') as ok`
  expect(row?.ok).toBe(true)
  host = (await pg`select hosting_id from cloud_studio_hostings`)[0]!.hosting_id
  await advertise(
    db,
    daemon,
    1,
    { [[host, user, current.releaseId, current.imageId].join(':')]: 'isolated' },
    undefined,
    profile,
  )
})

async function lease() {
  expect(await placeWorker(db, { daemon })).toBe(true)
  const [l] = await pg`select studio_credential_hash as hash,token from cloud_harness_leases`
  return l as { hash: string; token: string }
}
async function reserve(hash: string, id: string, proof: string = claim, epoch = 2) {
  const [r] =
    await pg`select native_reserve_v1(${hash},${model},${op},${proof},${epoch},${id}) as ok`
  return r?.ok as number
}
async function finish(
  hash: string,
  id: string,
  status: string = 'settled',
  input: number | null = 10,
  output: number | null = 3,
) {
  const [r] =
    await pg`select native_finish_v1(${id},${status},${input},${output},${hash},${claim}) as ok`
  return r?.ok as boolean
}
it('resolves one fresh runtime and requires a stopped, revoked, empty binding to renew access', async () => {
  const { hash } = await lease()
  const resolve = (project = 'project') => pg`select * from workload_runtime_v1(${project},${hash})`
  expect(await resolve()).toMatchObject([{ subject_id: agent, actor_id: user, model }])
  expect(await resolve('sibling')).toHaveLength(0)
  const renew = async (generation = 1, owner = user, profile = current.harnessId) => {
    const [r] =
      await pg`select workload_reauthorize_v1(${machine},${owner},'project',${agent},${generation},${model},${profile}) as ok`
    return r?.ok
  }
  expect(await renew()).toBe(false)
  await pg`delete from application_native_access_v1`
  expect(await resolve()).toHaveLength(0)
  expect(await renew()).toBe(false)
  await pg`delete from cloud_harness_leases`
  await pg`update cloud_hostings set daemon=null,phase='stopped',desired='stopped'`
  await pg`insert into application_native_queue_v1 values('project',${agent},1,false)`
  expect(await renew()).toBe(false)
  await pg`delete from application_native_queue_v1`
  expect(await renew(1, sender)).toBe(false)
  expect(await renew(1, user, alternate.harnessId)).toBe(false)
  expect(await renew()).toBe(true)
  expect(await renew()).toBe(false)
  expect(await read()).toMatchObject({ generation: 2, desired: 'stopped', canStart: false })
})

it('allows an explicit stop while parked and never treats an automatic standby as a manual pause', async () => {
  await pg`update cloud_hostings set desired='stopped',phase='stopped',sleeping=true`
  expect(await read()).toMatchObject({ desired: 'running', standby: true, canStart: false })
  expect((await post({ action: 'start', intent: randomUUID(), generation: 1 })).status).toBe(409)
  expect((await post({ action: 'drain', intent: randomUUID(), generation: 1 })).ok).toBe(true)
  expect(await read()).toMatchObject({
    generation: 2,
    desired: 'stopped',
    standby: false,
    canStart: true,
  })
})

it('stops charging after loss of a connection, with no automatic restart on resume', async () => {
  expect(await read()).toMatchObject({ modelAuthorized: true })
  await pg`delete from application_native_access_v1`
  expect(await read()).toMatchObject({ modelAuthorized: false, ready: false, canStart: false })
  await reconcileStudioGrants(db)
  await reconcileStudioGrants(db)
  expect(await read()).toMatchObject({ generation: 2, desired: 'stopped', canStart: false })
  const r = await post({ action: 'start', intent: randomUUID(), generation: 2 })
  expect(r.status).toBe(409)
  expect(await r.json()).toMatchObject({ error: 'model_authorization_required' })
  await pg`insert into application_native_access_v1 values('project',${agent},${user},${model})`
  await reconcileStudioGrants(db)
  expect(await read()).toMatchObject({ modelAuthorized: true, desired: 'stopped', canStart: true })
})

const api = new Hono()
api.use('*', async (c, next) => {
  const account = {
    sessionId,
    userId: user,
    username: 'u',
    email: 'qa@example.test',
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 10000),
  }
  c.set('user', { ...account, typ: 'access', tokenKind: 'jwt' })
  if (!c.req.header('x-no-session')) c.set('platformAccount', account)
  await next()
})
api.route(
  '/',
  studioBotControl(db, catalog, (x) => x === user),
)
const url = '/' + machine + '/studio-bots/project/' + agent
const post = (body: unknown) =>
  api.request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
const read = async () =>
  (await (await api.request(url)).json()) as {
    usage: Record<string, unknown>
    releases: string[]
    ready: boolean
  }

it('selects multiple native drivers on one node but never offers a silent driver switch', async () => {
  const choices =
    await pg`select release->>'releaseId' as id from workload_targets_v2(${user}) order by id`
  expect(choices.map((r) => r.id)).toEqual(['codex', 'r1'])
  expect(await pg`select * from workload_targets_v2(${sender})`).toHaveLength(0)
  expect(await read()).toMatchObject({
    provider: 'opencode',
    version: '2.6.7',
    releases: ['r1', 'r2'],
  })
  expect((await api.request(url, { headers: { 'x-no-session': '1' } })).status).toBe(401)
  expect((await api.request(url.replace(machine, randomUUID()))).status).toBe(404)
  const drain = { action: 'drain', generation: 1, intent: randomUUID() }
  const publish = { action: 'publish', generation: 2, intent: randomUUID(), releaseId: 'r2' }
  expect((await post({ ...publish, generation: 1 })).status).toBe(409)
  expect((await post({ ...publish, command: 'override' })).status).toBe(400)
  const [a, b] = await Promise.all([post(drain), post(drain)])
  expect(a.status).toBe(200)
  expect(await a.json()).toEqual(await b.json())
  expect((await post({ ...drain, generation: 2 })).status).toBe(409)
  expect((await post({ ...publish, releaseId: 'codex' })).status).toBe(409)
  expect(await (await post(publish)).json()).toMatchObject({
    botId: agent,
    generation: 3,
    revision: 2,
  })
  expect((await post({ ...drain, intent: randomUUID() })).status).toBe(409)
  expect((await post({ ...drain, generation: 3, intent: randomUUID() })).status).toBe(200)
  const rollback = { action: 'rollback', intent: randomUUID(), revision: 1, generation: 4 }
  expect(await (await post(rollback)).json()).toMatchObject({ generation: 5, revision: 1 })
  await pg`delete from platform_account_sessions`
  expect((await post(rollback)).status).toBe(404)
})

it('keeps operation intents unique across Bot identities under concurrent submission', async () => {
  const second = 'agent-' + randomUUID().replaceAll('-', '')
  await pg`insert into application_subjects_v1 values('project',${second},${user})`
  const [row] =
    await pg`select workload_create_v1(${machine},${user},'project',${second},${randomUUID()},1,${model},${JSON.stringify(alternate)}::text::jsonb,${'a'.repeat(64)},'isolated') as ok`
  expect(row?.ok).toBe(true)
  const status = await api.request(url)
  expect(status.headers.get('cache-control')).toBe('private, no-store')
  const drain = { action: 'drain', generation: 1, intent: randomUUID() }
  const send = (id: string) =>
    api.request(url.replace(agent, id), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(drain),
    })
  const results = await Promise.all([send(agent), send(second)])
  expect(results.map((r) => r.status).sort()).toEqual([200, 409])
  const success = results.find((r) => r.ok)!
  const conflict = results.find((r) => !r.ok)!
  const receipt = (await success.json()) as { botId: string }
  expect(await conflict.json()).toMatchObject({ error: 'key_conflict' })
  expect(await (await send(receipt.botId)).json()).toEqual(receipt)
  expect(await pg`select * from cloud_hosting_operations`).toHaveLength(1)
  expect(await pg`select * from cloud_hostings where desired='stopped'`).toHaveLength(1)
  expect(
    await pg`select * from cloud_hostings where generation=1 and desired='running'`,
  ).toHaveLength(1)
})

it('serializes holds, pins rates, deduplicates receipts and distinguishes uncertain usage', async () => {
  const { hash, token } = await lease()
  expect(await renewLease(db, daemon, host, token)).toBe(true)
  expect(await reserve(hash, randomUUID(), randomUUID())).toBe(-1)
  expect(await reserve(hash, randomUUID(), claim, 3)).toBe(-1)
  const ids = [randomUUID(), randomUUID()]
  const results = await Promise.all(ids.map((id) => reserve(hash, id)))
  expect([...results].sort((a, b) => a - b)).toEqual([-4, 128])
  const id = ids[results.indexOf(128)]!
  expect(await reserve(hash, id)).toBe(-2)
  expect(await finish(hash, id, 'settled', 129, 0)).toBe(false)
  expect(await finish(hash, id, 'limited')).toBe(true)
  expect(await finish(hash, id)).toBe(false)
  const rejected = randomUUID()
  expect(await reserve(hash, rejected)).toBe(128)
  expect(await finish(hash, rejected, 'rejected', null, null)).toBe(true)
  const lost = randomUUID()
  expect(await reserve(hash, lost)).toBe(128)
  expect(await finish(hash, lost, 'unknown', null, null)).toBe(true)
  expect(await reserve(hash, randomUUID())).toBe(-4)
  await pg`update cloud_native_prices set active=false`
  expect(await reserve(hash, randomUUID())).toBe(-3)
  const usage = (await read()).usage
  expect(usage).toMatchObject({
    intervals: 1,
    active: true,
    settled: 1,
    limited: 1,
    rejected: 1,
    uncertain: 1,
    pending: 0,
    inputTokens: '10',
    outputTokens: '3',
    modelMicros: '35',
    heldMicros: '640',
  })
  expect(BigInt(String(usage.totalMicros))).toBe(BigInt(String(usage.computeMicros)) + 35n)
  await pg`delete from cloud_harness_leases`
  const final = (await read()).usage
  expect(final.active).toBe(false)
  expect(await reserve(hash, randomUUID())).toBe(-1)
  await pg`select pg_sleep(0.01)`
  expect((await read()).usage).toEqual(final)
})

it('fences a stale offer immediately on grant withdrawal, including in-flight settlement', async () => {
  const { hash, token } = await lease()
  const id = randomUUID()
  expect(await reserve(hash, id)).toBe(128)
  await pg`update studio_service_access_v1 set role='viewer' where actor_id=${user}`
  expect((await api.request(url)).status).toBe(404)
  expect(await finish(hash, id)).toBe(false)
  expect(await reserve(hash, randomUUID())).toBe(-1)
  expect(await renewLease(db, daemon, host, token)).toBe(false)
  const [row] = await pg`select outcome,cost_micros from cloud_native_requests`
  expect(row).toMatchObject({ outcome: 'unknown', cost_micros: null })
  await pg`delete from cloud_harness_leases`
  await pg`update cloud_hostings set daemon=null`
  expect(await placeWorker(db, { daemon })).toBe(false)
  expect(await pg`select * from cloud_harness_leases`).toHaveLength(0)
  expect(await pg`select * from cloud_native_intervals`).toHaveLength(1)
  await pg`update studio_service_access_v1 set role='editor' where actor_id=${user}`
  await pg`delete from application_subjects_v1`
  expect(await placeWorker(db, { daemon })).toBe(false)
})

it('checks both accounts before admission and dispatch, preserving the lease and binding', async () => {
  await pg`update users set suspended_at=clock_timestamp() where id=${user}`
  expect(await placeWorker(db, { daemon })).toBe(false)
  await pg`update users set suspended_at=null`
  const { hash } = await lease()
  for (const id of [user, sender]) {
    const pending = randomUUID()
    expect(await reserve(hash, pending)).toBe(128)
    await pg`update users set suspended_at=clock_timestamp() where id=${id}`
    try {
      expect(await reserve(hash, randomUUID())).toBe(-1)
      expect(
        await pg`select vendor from native_connection_v1(${hash},${model},${op},${claim},2,${pending})`,
      ).toHaveLength(0)
      expect(await finish(hash, pending, 'rejected', null, null)).toBe(true)
      await reconcileStudioGrants(db)
      expect(
        await pg`select * from cloud_harness_leases where studio_credential_hash=${hash}`,
      ).toHaveLength(1)
      expect(await pg`select * from cloud_studio_hostings where revoked_at is null`).toHaveLength(1)
    } finally {
      await pg`update users set suspended_at=null`
    }
  }
  expect(await reserve(hash, randomUUID())).toBe(128)
})

it('requires a live requesting member and never trusts a previous lease on restart', async () => {
  const original = await lease()
  await pg`update studio_service_access_v1 set role='viewer' where actor_id=${sender}`
  expect(await reserve(original.hash, randomUUID())).toBe(-1)
  await pg`update studio_service_access_v1 set role='editor' where actor_id=${sender}`
  await pg`update cloud_harness_leases set expires_at=now()-interval '1s'`
  expect(await reserve(original.hash, randomUUID())).toBe(-1)
  const next = await lease()
  expect(next.hash).not.toBe(original.hash)
  expect(await reserve(original.hash, randomUUID())).toBe(-1)
  expect(await reserve(next.hash, randomUUID())).toBe(128)
  expect((await read()).usage).toMatchObject({ intervals: 2, pending: 1, active: true })
  await pg`update cloud_studio_hostings set revoked_at=clock_timestamp()`
  expect(await pg`select * from cloud_native_intervals where closed is null`).toHaveLength(0)
})

it('hides signed runtimes without pricing or the projection for live Studio turns', async () => {
  expect(await nativeMeterReady(db, model)).toBe(true)
  expect(await nativeMeterReady(db, model + '-other')).toBe(false)
  await pg`update cloud_native_prices set active=false`
  expect(await nativeMeterReady(db, model)).toBe(false)
  await pg`update cloud_native_prices set active=true`
  await pg`alter table application_model_claims_v1 rename to missing_model_claims`
  try {
    expect(await nativeMeterReady(db, model)).toBe(false)
  } finally {
    await pg`alter table missing_model_claims rename to application_model_claims_v1`
  }
})

it('fences automatic CLI retries by turn even with a fresh request ID and sufficient budget', async () => {
  const { hash } = await lease()
  await pg`update cloud_native_prices set model_budget_micros=10000`
  const ids = [randomUUID(), randomUUID()]
  const results = await Promise.all(ids.map((id) => reserve(hash, id)))
  expect([...results].sort((a, b) => a - b)).toEqual([-2, 128])
  expect(await finish(hash, ids[results.indexOf(128)]!, 'unknown', null, null)).toBe(true)
  expect(await reserve(hash, randomUUID())).toBe(-2)
  await pg`update application_model_claims_v1 set generation=3`
  expect(await reserve(hash, randomUUID(), claim, 3)).toBe(-2)
  expect(await pg`select * from cloud_native_requests`).toHaveLength(1)
  const other = randomUUID()
  await pg`update application_model_claims_v1 set operation_id=${other}`
  const [row] =
    await pg`select native_reserve_v1(${hash},${model},${other},${claim},3,${randomUUID()}) as ok`
  expect(row?.ok).toBe(128)
})

it('releases an undispatched hold after a crash but keeps an uncertain dispatch fenced', async () => {
  const { hash } = await lease()
  await pg`update cloud_native_prices set model_budget_micros=10000`
  const old = randomUUID()
  expect(await reserve(hash, old)).toBe(128)
  await reconcileStudioGrants(db)
  expect((await read()).usage).toMatchObject({ pending: 1 })
  await pg`update cloud_native_requests set started=now()-interval '31 seconds' where request_id=${old}`
  expect(
    await pg`select * from native_connection_v1(${hash},${model},${op},${claim},2,${old})`,
  ).toHaveLength(0)
  await Promise.all([reconcileStudioGrants(db), reconcileStudioGrants(db)])
  expect((await read()).usage).toMatchObject({ rejected: 1, heldMicros: '0' })
  const sent = randomUUID()
  expect(await reserve(hash, sent)).toBe(128)
  expect(
    await pg`select vendor from native_connection_v1(${hash},${model},${op},${claim},2,${sent})`,
  ).toHaveLength(1)
  await pg`update cloud_native_requests set started=now()-interval '6 minutes' where request_id=${sent}`
  await reconcileStudioGrants(db)
  expect(
    (
      await pg`select outcome,finished is not null as closed from cloud_native_requests where request_id=${sent}`
    )[0],
  ).toEqual({ outcome: 'unknown', closed: true })
  expect((await read()).usage).toMatchObject({ uncertain: 1, pending: 0 })
  expect(await reserve(hash, randomUUID())).toBe(-2)
})

it('only the original live claim can dispatch a reserved call, once, and removal fences the lease', async () => {
  const { hash, token } = await lease()
  const id = randomUUID()
  const dispatch = (proof: string = claim) =>
    pg`select vendor from native_connection_v1(${hash},${model},${op},${proof},2,${id})`
  expect(await dispatch()).toHaveLength(0)
  expect(await reserve(hash, id)).toBe(128)
  expect(await dispatch(randomUUID())).toHaveLength(0)
  expect((await Promise.all([dispatch(), dispatch()])).flat()).toEqual([{ vendor: 'deepseek' }])
  await pg`delete from application_native_access_v1`
  expect(await finish(hash, id)).toBe(false)
  expect(await reserve(hash, randomUUID())).toBe(-1)
  expect(
    await pg`update cloud_harness_leases set expires_at=now()+interval '15 seconds' where token=${token} returning token`,
  ).toHaveLength(0)
})
