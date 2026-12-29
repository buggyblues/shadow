import { installComputeOwners } from './fixtures/compute-owners'
import { createHash, randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import * as schema from '../src/db/schema'
import { encodeSnapshot, objectKey, workspaceClient } from '../src/lib/workspace-objects'
import { collectWorkspaceStorage } from '../src/modules/storage/services/workspace-gc.service'
import { runWorkspaceMaintenance } from '../src/modules/storage/services/workspace-maintenance.service'
import {
  admits,
  lockOwner,
  preflight,
  tryLockWorkspaceSweep,
  usage,
} from '../src/modules/storage/services/workspace-quota.service'
import { installWorkspaceAccounting } from './fixtures/workspace-accounting'

process.env.JWT_SECRET ??= 'workspace-quota-test'
const { createSandboxWorkspaceHandler } = await import(
  '../src/modules/storage/routes/sandbox-workspace.handler'
)
const { deviceToken, withDevices } = await import('./fixtures/compute-auth')
const ns = 'test_quota_' + randomUUID().replaceAll('-', '')
const client = postgres(
  process.env.DATABASE_URL ?? 'postgresql://shadow:shadow@127.0.0.1:5432/shadow',
  {
    connection: { search_path: ns },
    max: 6,
    onnotice: () => {},
  },
)
const db = drizzle(client, { schema })
const storage = process.env.SHADOW_TEST_RUSTFS === '1' ? workspaceClient() : null
const bucket = 'shadow-quota-' + randomUUID()
const s = schema.sandboxSnapshots
const c = schema.harnessCheckpoints
const oldOwner = randomUUID(),
  peer = randomUUID(),
  historyOwner = randomUUID()
const text = '快照'
const inline = [
  { name: 'a', content: text },
  { name: 'b', content: text },
]
const entry = {
  name: 'a',
  sha256: createHash('sha256').update(text).digest('hex'),
  bytes: Buffer.byteLength(text),
}
const manifest = { version: 1 as const, bucket, entries: [entry, { ...entry, name: 'b' }] }
const revision = {
  userId: oldOwner,
  workspaceId: randomUUID(),
  revision: 1,
  name: 'test',
  files: inline,
}
const checkpoint = {
  userId: oldOwner,
  hostingId: randomUUID(),
  identity: 'a',
  revision: 1,
  ticket: randomUUID(),
  daemon: 'test',
  volume: 'test',
  manifest: { ...manifest, entries: [{ ...entry, name: 'project/a' }] },
}
const day = 86400000
beforeAll(async () => {
  if (storage) await storage.makeBucket(bucket)
  await client.unsafe('create schema ' + ns)
  for (const table of [
    'sandbox_snapshots',
    'cloud_harness_checkpoints',
    'cloud_sandbox_jobs',
    'cloud_hostings',
    'cloud_computers',
    'cloud_harness_leases',
  ]) {
    await client`create table ${client(table)} (like public.${client(table)} including all)`
  }
  await db
    .insert(s)
    .values([revision, { ...revision, userId: peer }, { ...revision, revision: 2, files: [] }])
  await db.insert(c).values(checkpoint)
  await client`insert into sandbox_snapshots(user_id,workspace_id,revision,name,files)
    select ${historyOwner},${randomUUID()},i,'history',jsonb_build_array(jsonb_build_object('name','file','content',i::text))
    from generate_series(1,512) i`
  await installWorkspaceAccounting(client)
})
afterEach(() => vi.unstubAllEnvs())
afterAll(async () => {
  await client.unsafe('drop schema if exists ' + ns + ' cascade')
  await client.end()
  if (storage) {
    for await (const obj of storage.listObjectsV2(bucket, '', true))
      if (obj.name) await storage.removeObject(bucket, obj.name)
    await storage.removeBucket(bucket)
  }
})

it('backfills mixed history, counts empty versions and maintains references through migration, updates, conflicts and rollback', async () => {
  const refs = async () =>
    (
      await db
        .select()
        .from(schema.workspaceObjectRefs)
        .where(eq(schema.workspaceObjectRefs.userId, oldOwner))
    )[0]
  expect(await usage(db, oldOwner)).toMatchObject({ bytes: 6, objects: 1, versions: 3 })
  expect(await refs()).toMatchObject({ refs: 2, storedRefs: 1 })
  await db
    .update(s)
    .set({ files: null, manifest })
    .where(and(eq(s.userId, oldOwner), eq(s.revision, 1)))
  await db.update(c).set({ ticket: randomUUID(), userId: oldOwner }).where(eq(c.userId, oldOwner))
  await db.insert(s).values(revision).onConflictDoNothing()
  expect(await refs()).toMatchObject({ refs: 2, storedRefs: 2 })
  await expect(
    db.transaction(async (tx) => {
      await tx.delete(c).where(eq(c.userId, oldOwner))
      await tx.delete(s).where(eq(s.userId, oldOwner))
      expect(await usage(tx, oldOwner)).toMatchObject({ bytes: 0, objects: 0, versions: 0 })
      throw Error('rollback')
    }),
  ).rejects.toThrow('rollback')
  expect(await usage(db, oldOwner)).toMatchObject({ bytes: 6, objects: 1, versions: 3 })
  await db.delete(s).where(eq(s.userId, oldOwner))
  expect(await refs()).toMatchObject({ refs: 1, storedRefs: 1 })
  await db.delete(c).where(eq(c.userId, oldOwner))
  expect(await refs()).toBeUndefined()
  expect(await usage(db, oldOwner)).toMatchObject({ bytes: 0, objects: 0, versions: 0 })
  expect(await usage(db, peer)).toMatchObject({ bytes: 6, objects: 1, versions: 1 })
})

it('reads one usage row for 512 distinct historical versions and inspects only candidate digests', async () => {
  const statements: string[] = []
  const logged = drizzle(client, {
    schema,
    logger: {
      logQuery(query) {
        statements.push(query)
      },
    },
  })
  expect(await usage(logged, historyOwner)).toMatchObject({
    bytes: 1428,
    objects: 512,
    versions: 512,
  })
  expect(statements).toHaveLength(1)
  expect(statements[0]).toContain('workspace_usage')
  await logged.transaction(async (tx) => {
    await lockOwner(tx, historyOwner)
    expect(await admits(tx, historyOwner, { files: inline, manifest: null })).toBe(true)
  })
  expect(statements.join(' ')).toContain('workspace_object_refs')
  expect(statements.join(' ')).not.toMatch(
    /sandbox_snapshots|cloud_harness_checkpoints|jsonb_array_elements/,
  )
  if (process.env.SHADOW_WORKSPACE_PROFILE === '1') {
    // Compare actual plans on this fixture. Do not gate CI on machine timing.
    const history = `with history as (
        select files,manifest from sandbox_snapshots where user_id=$1
        union all select null::jsonb,manifest from cloud_harness_checkpoints where user_id=$1
      ), blobs as (
        select item->>'sha256' as hash,(item->>'bytes')::bigint as size
        from history cross join lateral jsonb_array_elements(manifest->'entries') item
        union all
        select encode(sha256(convert_to(item->>'content','UTF8')),'hex'),octet_length(item->>'content')
        from history cross join lateral jsonb_array_elements(files) item
      ), totals as (select count(*) as versions from history)
      select hash,max(size),versions from totals left join blobs on true group by hash,versions`
    const profile = async (query: string) => {
      const ms: number[] = []
      let rows = 0
      for (let i = 0; i < 7; i++) {
        const [result] = await client.unsafe('explain (analyze,format json) ' + query, [
          historyOwner,
        ])
        const plan = result?.['QUERY PLAN'][0]
        rows = plan.Plan['Actual Rows']
        ms.push(plan['Execution Time'])
      }
      return { rows, medianMs: ms.sort((a, b) => a - b)[3] }
    }
    const before = await profile(history)
    const after = await profile(statements[0]!)
    expect([before.rows, after.rows]).toEqual([512, 1])
    process.stdout.write('workspace-usage ' + JSON.stringify({ before, after }) + '\n')
  }
})

it('serializes concurrent full replacements across different workspaces while allowing digest reuse', async () => {
  vi.stubEnv('SHADOW_WORKSPACE_BUCKET', '')
  vi.stubEnv('SHADOW_WORKSPACE_QUOTA_BYTES', '4')
  const owner = randomUUID()
  await installComputeOwners(client, owner)
  const api = withDevices(db, createSandboxWorkspaceHandler(db, owner))
  const keys = [randomUUID(), randomUUID()]
  await db
    .insert(s)
    .values(keys.map((workspaceId) => ({ ...revision, userId: owner, workspaceId, files: [] })))
  const put = (index: number, content: string) =>
    api.request('/' + keys[index], {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + deviceToken(owner),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ revision: 1, files: [{ name: 'a', content }] }),
    })
  const values = ['aaaa', 'bbbb']
  const replies = await Promise.all(values.map((value, i) => put(i, value)))
  expect(replies.map((res) => res.status).sort()).toEqual([200, 413])
  const winner = replies.findIndex((res) => res.status === 200)
  expect((await put(1 - winner, values[winner]!)).status).toBe(200)
  expect(await usage(db, owner)).toEqual({ bytes: 4, quota: 4, objects: 1, versions: 4 })
})

it.skipIf(!storage)(
  'blocks physical GC during object preparation without blocking competing owner writes',
  async () => {
    vi.stubEnv('SHADOW_WORKSPACE_BUCKET', bucket)
    const owner = randomUUID()
    const row = await encodeSnapshot(owner, inline)
    await db.transaction(async (tx) => {
      const checked = await preflight(tx, owner, row)
      expect(checked).toBeDefined()
      await db.transaction(async (concurrent) => {
        expect(await tryLockWorkspaceSweep(concurrent, owner)).toBe(false)
        const [lock] = await concurrent.execute<{ acquired: boolean }>(
          sql`select pg_try_advisory_xact_lock(hashtextextended(${'sandbox-files:' + owner},0)) as acquired`,
        )
        expect(lock?.acquired).toBe(true)
      })
      await lockOwner(tx, owner)
      expect(await admits(tx, owner, row, 'sandbox', checked)).toBe(true)
    })
    expect(await db.transaction((tx) => tryLockWorkspaceSweep(tx, owner))).toBe(true)
  },
)

it.skipIf(!storage)(
  'keeps every live and rollback pin while pruning only unreachable revisions',
  async () => {
    vi.stubEnv('SHADOW_WORKSPACE_BUCKET', bucket)
    vi.stubEnv('SHADOW_WORKSPACE_RETENTION_DAYS', '30')
    const owner = randomUUID(),
      workspace = randomUUID(),
      host = randomUUID()
    await client`insert into sandbox_snapshots (user_id, workspace_id,revision,name,files,created_at)
    select ${owner},${workspace},i,'pins','[]'::jsonb, now()-interval '40 days' from generate_series(1,8) i`
    await client`insert into cloud_computers(user_id,public_id,workspace_id,hosting_id,request_key,request_digest,
      seed_revision,app,app_active,app_history)
    values (${owner},'test',${workspace},${host},'test','test',1,
      '{"revision":2}'::jsonb,'{"revision":3}'::jsonb,'[{"revision":4}]'::jsonb)`
    await client`insert into cloud_harness_leases(hosting_id,daemon,token,identity,expires_at,workspace_revision)
    values (${host},'test',${randomUUID()},'test',now()+interval '1 hour',5)`
    await db.insert(schema.sandboxJobs).values({
      userId: owner,
      task: 'node',
      timeoutSeconds: 10,
      requestKey: 'test',
      digest: 'test',
      status: 'queued',
      workspace: { workspaceId: workspace.toUpperCase(), revision: 6, writeBack: false },
    })
    await collectWorkspaceStorage(db)
    const kept = await db
      .select({ revision: s.revision })
      .from(s)
      .where(eq(s.userId, owner))
      .orderBy(s.revision)
    expect(kept.map((row) => row.revision)).toEqual([1, 2, 3, 4, 5, 6, 8])
    expect(await usage(db, owner)).toMatchObject({ versions: 7, objects: 0 })
  },
)

it.skipIf(!storage)(
  'never removes a live object if a partial restore has damaged the derived counts',
  async () => {
    vi.stubEnv('SHADOW_WORKSPACE_BUCKET', bucket)
    const owner = randomUUID()
    await db
      .insert(s)
      .values({ ...revision, userId: owner, ...(await encodeSnapshot(owner, inline)) })
    await client`update workspace_object_refs set stored_refs=0 where user_id=${owner}`
    try {
      await expect(collectWorkspaceStorage(db, Date.now() + 2 * day)).rejects.toThrow(
        'accounting mismatch',
      )
      expect((await storage!.statObject(bucket, objectKey(owner, entry.sha256))).size).toBe(6)
    } finally {
      await client`update workspace_object_refs set stored_refs=1 where user_id=${owner}`
    }
  },
)

it.skipIf(!storage)(
  'elects one dry run, reports retained versions and recoverable errors, applies only to a confirmed bucket',
  async () => {
    vi.stubEnv('SHADOW_WORKSPACE_BUCKET', bucket)
    vi.stubEnv('SHADOW_WORKSPACE_GC', 'false')
    vi.stubEnv('SHADOW_WORKSPACE_MAINTENANCE', 'dry-run')
    vi.stubEnv('SHADOW_WORKSPACE_RETENTION_DAYS', '30')
    const owner = randomUUID()
    const row = await encodeSnapshot(owner, inline)
    const workspaceId = randomUUID()
    await db.insert(s).values([
      { ...revision, userId: owner, workspaceId, ...row },
      { ...revision, userId: owner, workspaceId, revision: 2, files: [] },
    ])
    const now = Date.now() + 40 * day
    const pair = await Promise.all([
      runWorkspaceMaintenance(db, now),
      runWorkspaceMaintenance(db, now),
    ])
    const reports = pair.filter(Boolean)
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({ mode: 'dry-run', outcome: 'ok' })
    expect(reports[0]?.objects).toBeGreaterThan(0)
    expect(await usage(db, owner)).toMatchObject({ objects: 1, versions: 2 })
    expect((await storage!.statObject(bucket, objectKey(owner, entry.sha256))).size).toBe(6)
    vi.stubEnv('SHADOW_WORKSPACE_MAINTENANCE', 'apply')
    vi.stubEnv('SHADOW_WORKSPACE_GC_BUCKET', bucket)
    expect(await runWorkspaceMaintenance(db, now)).toEqual({ ...reports[0], mode: 'apply' })
    expect(await usage(db, owner)).toMatchObject({ objects: 0, versions: 1 })
    await expect(storage!.statObject(bucket, objectKey(owner, entry.sha256))).rejects.toBeDefined()
    const status = async () =>
      (
        await db
          .select()
          .from(schema.workspaceGcStatus)
          .where(eq(schema.workspaceGcStatus.mode, 'apply'))
      )[0]
    const successAt = (await status())?.lastSuccessAt
    expect(successAt).toBeInstanceOf(Date)
    await db.insert(s).values({
      ...revision,
      userId: owner,
      workspaceId,
      revision: 3,
      files: null,
      manifest: { ...manifest, bucket: 'foreign' },
    })
    expect(await runWorkspaceMaintenance(db, now + day)).toMatchObject({ outcome: 'failed' })
    expect(await status()).toMatchObject({ outcome: 'failed', lastSuccessAt: successAt })
  },
  30000,
)
