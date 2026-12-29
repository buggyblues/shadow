import { installComputeOwners } from './fixtures/compute-owners'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as schema from '../src/db/schema'
import { dockerSandboxRunner } from '../src/lib/docker-sandbox-runner'
import { workspaceClient } from '../src/lib/workspace-objects'
import {
  claimJob,
  processJob,
  reapAbandonedJobs,
  type SandboxRunner,
} from '../src/modules/compute/services/sandbox-job.service'
import { installWorkspaceAccounting } from './fixtures/workspace-accounting'

process.env.JWT_SECRET ??= 'test-sandbox-only'
const { createSandboxJobHandler } = await import(
  '../src/modules/compute/routes/sandbox-job.handler'
)
const { deviceToken, withDevices } = await import('./fixtures/compute-auth')
const url = process.env.DATABASE_URL ?? 'postgresql://shadow:shadow@127.0.0.1:5432/shadow'
// Isolate queue consumers from all other tests and local development jobs.
const ns = 'test_jobs_' + randomUUID().replaceAll('-', '')
const client = postgres(url, { connection: { search_path: ns } })
const db = drizzle(client, { schema })
const jobs = schema.sandboxJobs
const owner = randomUUID()
const app = withDevices(db, createSandboxJobHandler(db, owner))
const call = (path: string, userId = owner, key?: string, input = '你好 world') =>
  app.request('/' + path, {
    method: key || path.endsWith('/cancel') ? 'POST' : 'GET',
    headers: {
      Authorization: 'Bearer ' + deviceToken(userId),
      'Content-Type': 'application/json',
      'Idempotency-Key': key ?? '',
    },
    body: key ? JSON.stringify({ task: 'text-stats', input }) : undefined,
  })
async function submit() {
  const response = await call('', owner, randomUUID())
  expect(response.status).toBe(202)
  return ((await response.json()) as { id: string }).id
}
const runner: SandboxRunner = {
  id: 'test',
  run: async () => ({ bytes: 12, lines: 1, words: 2 }),
  remove: async () => {},
}
const rust = process.env.SHADOW_TEST_RUSTFS === '1' ? workspaceClient() : null
const bucket = 'shadow-test-' + randomUUID()
beforeAll(async () => {
  vi.stubEnv('SHADOW_WORKSPACE_BUCKET', rust ? bucket : '')
  if (rust) await rust.makeBucket(bucket)

  await client.unsafe('create schema ' + ns)
  await installComputeOwners(client, owner, other)
  for (const table of ['cloud_compute_allocations', 'cloud_hostings', 'cloud_workstations'])
    await client.unsafe(
      'create table ' + ns + '.' + table + ' (like public.' + table + ' including all)',
    )
  await client.unsafe(
    'create table ' +
      ns +
      '.cloud_harness_checkpoints (like public.cloud_harness_checkpoints including all)',
  )
  await client.unsafe(
    'create table ' + ns + '.cloud_harness_leases (like public.cloud_harness_leases including all)',
  )
  await client.unsafe(
    'create table ' + ns + '.cloud_computers (like public.cloud_computers including all)',
  )
  await client.unsafe(
    'create table ' + ns + '.sandbox_snapshots (like public.sandbox_snapshots including all)',
  )
  await client.unsafe(
    'create table ' + ns + '.cloud_sandbox_jobs (like public.cloud_sandbox_jobs including all)',
  )
  await installWorkspaceAccounting(client)
})
afterAll(async () => {
  await client.unsafe('drop schema if exists ' + ns + ' cascade')
  await client.end()
  vi.unstubAllEnvs()
  if (rust) {
    for await (const item of rust.listObjectsV2(bucket, '', true))
      if (item.name) await rust.removeObject(bucket, item.name)
    await rust.removeBucket(bucket)
  }
})
describe('sandbox queue', () => {
  it('scopes access, checks keys and cancels queued jobs', async () => {
    expect((await app.request('/')).status).toBe(401)
    expect((await call('', other, 'test')).status).toBe(403)
    expect((await call('bad')).status).toBe(404)
    const [a, b] = await Promise.all([call('', owner, 'same'), call('', owner, 'same')])
    expect([a.status, b.status].sort()).toEqual([200, 202])
    const { id } = (await a.json()) as { id: string }
    expect(await b.json()).toMatchObject({ id })
    expect((await call('', owner, 'same', 'different')).status).toBe(409)
    for (const path of [id, id + '/artifact', id + '/cancel'])
      expect((await call(path, other)).status).toBe(404)
    expect((await call(id + '/artifact')).status).toBe(409)
    expect(await (await call(id + '/cancel')).json()).toMatchObject({ status: 'cancelled' })
    expect(await processJob(db, runner)).toBe(false)
  })
  it('claims once, aborts a running job and removes its sandbox', async () => {
    const id = await submit()
    const remove = vi.fn(async () => {})
    const worker = processJob(db, {
      ...runner,
      remove,
      run: async (_, __, signal) => {
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        )
        throw Error('cancelled')
      },
    })
    await vi.waitFor(async () =>
      expect(await (await call(id)).json()).toMatchObject({ status: 'running' }),
    )
    expect(await processJob(db, runner)).toBe(false)
    await call(id + '/cancel')
    await worker
    expect(remove).toHaveBeenCalledWith(id)
    expect(await (await call(id)).json()).toMatchObject({ status: 'cancelled' })
  })
  it('times out and clears input', async () => {
    const id = await submit()
    await db.update(jobs).set({ timeoutSeconds: 1 }).where(eq(jobs.id, id))
    await processJob(db, {
      ...runner,
      run: (_, __, signal) =>
        new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(Error('deadline'))),
        ),
    })
    const [row] = await db.select().from(jobs).where(eq(jobs.id, id))
    expect(row).toMatchObject({ status: 'timed_out', input: null, artifact: null })
  })
  it('recovers on the original daemon without replay after a cleanup failure', async () => {
    const id = await submit()
    await expect(
      processJob(db, {
        ...runner,
        remove: async () => {
          throw Error('offline')
        },
      }),
    ).rejects.toThrow()
    await db.update(jobs).set({ leaseUntil: sql`now()-interval '1 second'` }).where(eq(jobs.id, id))
    expect(await claimJob(db, 'other')).toBeUndefined()
    const run = vi.fn(runner.run)
    expect(await processJob(db, { ...runner, run })).toBe(true)
    expect(run).not.toHaveBeenCalled()
    expect((await call(id + '/artifact')).status).toBe(409)
  })
  it.skipIf(!process.env.SHADOW_TEST_IMAGE)(
    'executes in Docker and removes the container',
    async () => {
      const id = await submit()
      const docker = await dockerSandboxRunner(process.env.SHADOW_TEST_IMAGE!)
      await processJob(db, docker)
      expect(await (await call(id + '/artifact')).json()).toEqual({ bytes: 12, words: 2, lines: 1 })
      expect(
        execFileSync('docker', ['ps', '-aq', '--filter', 'label=shadow.job=' + id], {
          encoding: 'utf8',
        }).trim(),
      ).toBe('')
    },
    30000,
  )

  it.skipIf(!process.env.SHADOW_TEST_SLOW_IMAGE).each(['cancelled', 'timed_out'])(
    'removes a live container when %s',
    async (status) => {
      const docker = await dockerSandboxRunner(process.env.SHADOW_TEST_SLOW_IMAGE!)
      const id = await submit()
      if (status === 'timed_out')
        await db.update(jobs).set({ timeoutSeconds: 4 }).where(eq(jobs.id, id))
      const worker = processJob(db, docker)
      const containers = (flag: string) =>
        execFileSync('docker', ['ps', flag, '--filter', 'label=shadow.job=' + id], {
          encoding: 'utf8',
        }).trim()
      await vi.waitFor(() => expect(containers('-q')).not.toBe(''), {
        timeout: 6000,
        interval: 200,
      })
      if (status === 'cancelled') await call(id + '/cancel')
      await worker
      expect(await (await call(id)).json()).toMatchObject({ status })
      expect(containers('-aq')).toBe('')
    },
    20000,
  )
})

function code(task: string, input: string, enabled = true) {
  return withDevices(db, createSandboxJobHandler(db, owner, enabled ? [owner] : [])).request('/', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + deviceToken(owner),
      'Idempotency-Key': randomUUID(),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      task,
      input,
      files: [
        { name: 'in.txt', content: '虾豆' },
        { name: '.main.py', content: 'unchanged' },
        { name: '.main.mjs', content: 'unchanged' },
      ],
      outputs: ['out.txt'],
      timeoutSeconds: 10,
    }),
  })
}

it('requires separate API and worker grants', async () => {
  expect((await code('python', '', false)).status).toBe(403)
  const response = await code('python', '')
  const { id } = (await response.json()) as { id: string }
  expect(await processJob(db, runner)).toBe(false)
  expect((await call(id + '/cancel')).status).toBe(200)
})

it.skipIf(!process.env.SHADOW_TEST_RUNTIME).each([
  [
    'node',
    "import fs from 'node:fs';fs.writeFileSync('out.txt',fs.readFileSync('in.txt'));console.log('ok')",
    null,
  ],
  [
    'python',
    "from pathlib import Path; Path('out.txt').write_text(Path('in.txt').read_text()); print('ok')",
    null,
  ],
  ['python', "import sys; print('oops', file=sys.stderr);sys.exit(3)", 'process_failed'],
  ['node', "import fs from 'node:fs';fs.symlinkSync('in.txt','out.txt')", 'invalid_output'],
  ['node', "console.log('a'.repeat(100000))", 'log_limit'],
] as const)(
  'runs %s with expected result %s',
  async (task, input, error) => {
    const res = await code(task, input)
    expect(res.status).toBe(202)
    const { id } = (await res.json()) as { id: string }
    const docker = await dockerSandboxRunner(process.env.SHADOW_TEST_RUNTIME!, [owner])
    expect(await processJob(db, docker)).toBe(true)
    expect((await call(id + '/logs', other)).status).toBe(404)
    const logs = await (await call(id + '/logs')).json()
    expect(logs).toMatchObject({ error })
    expect(await (await call(id)).json()).toMatchObject({ status: error ? 'failed' : 'succeeded' })
    if (error) {
      expect((await call(id + '/artifact')).status).toBe(409)
      if (error === 'process_failed') expect(logs).toMatchObject({ stderr: 'oops\n', exitCode: 3 })
    } else {
      expect(logs).toMatchObject({ stdout: 'ok\n', exitCode: 0 })
      expect(await (await call(id + '/artifact')).json()).toEqual({
        files: [{ name: 'out.txt', content: '虾豆' }],
      })
    }
  },
  25000,
)

const { createSandboxWorkspaceHandler } = await import(
  '../src/modules/storage/routes/sandbox-workspace.handler'
)
const other = randomUUID()
const workspaces = withDevices(db, createSandboxWorkspaceHandler(db, owner + ',' + other))
const jobApi = withDevices(db, createSandboxJobHandler(db, owner + ',' + other, [owner, other]))
function request(path: string, body?: unknown, userId = owner, job = false) {
  return (job ? jobApi : workspaces).request('/' + path, {
    method: body ? (path ? 'PUT' : 'POST') : 'GET',
    headers: {
      Authorization: 'Bearer ' + deviceToken(userId),
      'Idempotency-Key': randomUUID(),
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  })
}
const initial = [
  { name: 'counter', content: '1' },
  { name: 'keep', content: '虾豆' },
]
async function space() {
  const res = await request('', { name: 'test', files: initial })
  expect(res.status).toBe(201)
  return ((await res.json()) as { workspaceId: string }).workspaceId
}
function task(workspaceId: string, revision = 1, writeBack = true) {
  return {
    workspace: { workspaceId, revision, writeBack },
    task: 'python',
    input: "from pathlib import Path; f=Path('counter'); f.write_text(str(int(f.read_text())+1))",
    outputs: ['counter'],
  }
}
it('isolates snapshot reads and job bindings, serializes concurrent edits and supports rollback', async () => {
  const id = await space()
  const edit = { revision: 1, files: [] }
  expect((await request(id, undefined, other)).status).toBe(404)
  expect((await request(id, edit, other)).status).toBe(404)
  expect((await request('', task(id), other, true)).status).toBe(404)
  expect(await (await request('', undefined, other)).json()).toEqual({ items: [], next: null })
  const writes = await Promise.all([request(id, edit), request(id, edit)])
  expect(writes.map((r) => r.status).sort()).toEqual([200, 409])
  expect(await (await request(id)).json()).toMatchObject({ revision: 2, files: [] })
  const old = (await (await request(id + '?revision=1')).json()) as { files: unknown }
  expect(old.files).toEqual(initial)
  expect((await request(id, { revision: 2, files: old.files })).status).toBe(200)
  expect(await (await request('')).json()).toMatchObject({
    items: expect.arrayContaining([expect.objectContaining({ workspaceId: id, revision: 3 })]),
    next: null,
  })
})
it('does not publish failed jobs or overwrite a newer snapshot', async () => {
  const id = await space()
  const worker: SandboxRunner = {
    ...runner,
    programmers: [owner],
    run: async () => ({
      stdout: '',
      stderr: '',
      exitCode: 0,
      error: null,
      files: [{ name: 'counter', content: '2' }],
    }),
  }
  for (const expected of ['saved', 'conflict', null]) {
    const res = await request('', task(id), owner, true)
    const job = (await res.json()) as { id: string }
    await processJob(
      db,
      expected
        ? worker
        : {
            ...worker,
            run: async () => {
              throw Error('failed')
            },
          },
    )
    expect(await (await call(job.id)).json()).toMatchObject({
      writeStatus: expected,
      status: expected ? 'succeeded' : 'failed',
    })
    if (expected === 'conflict') expect((await call(job.id + '/artifact')).status).toBe(200)
  }
  expect(await (await request(id)).json()).toMatchObject({ revision: 2 })
})
it.skipIf(!process.env.SHADOW_TEST_RUNTIME)(
  'restores the pinned revision across fresh Docker containers',
  async () => {
    const id = await space()
    const docker = await dockerSandboxRunner(process.env.SHADOW_TEST_RUNTIME!, [owner])
    for (const [revision, writeBack] of [
      [1, true],
      [2, true],
      [1, false],
    ] as const) {
      const res = await request('', task(id, revision, writeBack), owner, true)
      const job = (await res.json()) as { id: string }
      await processJob(db, docker)
      expect(await (await call(job.id + '/artifact')).json()).toEqual({
        files: [{ name: 'counter', content: String(revision + 1) }],
      })
    }
    expect(await (await request(id)).json()).toMatchObject({
      revision: 3,
      files: [{ name: 'counter', content: '3' }, initial[1]],
    })
  },
  30000,
)

it.skipIf(!rust)(
  'stores private references, reuses unchanged objects and detects tampering',
  async () => {
    const files = [
      { name: 'empty', content: '' },
      { name: 'data', content: 'one' },
    ]
    const created = await request('', { name: 'objects', files })
    expect(created.status).toBe(201)
    const { workspaceId: id } = (await created.json()) as { workspaceId: string }
    expect((await request(id, { revision: 1, files })).status).toBe(200)
    const rows = await db
      .select()
      .from(schema.sandboxSnapshots)
      .where(eq(schema.sandboxSnapshots.workspaceId, id))
      .orderBy(schema.sandboxSnapshots.revision)
    expect(rows[0]?.files).toBeNull()
    expect(rows[0]?.manifest?.entries.length).toBe(2)
    expect(rows[1]?.manifest).toEqual(rows[0]?.manifest)
    const restored = await (await request(id)).json()
    expect(restored).toMatchObject({ files })
    expect(restored).not.toHaveProperty('manifest')
    const key = 'v1/' + owner + '/' + rows[0]?.manifest?.entries[1]?.sha256
    const { auditWorkspaceStorage } = await import(
      '../src/modules/storage/services/workspace-migration.service'
    )
    const report = await auditWorkspaceStorage(db)
    expect(report.missing).toBe(0)
    expect(report.logicalBytes).toBeGreaterThan(report.storedBytes)
    await rust!.putObject(bucket, key, Buffer.from('two'))
    expect((await request(id)).status).toBe(503)
    expect((await request(id, { revision: 2, files })).status).toBe(503)
    expect((await request(id + '?revision=3')).status).toBe(404)
    await rust!.removeObject(bucket, key)
    expect((await auditWorkspaceStorage(db)).missing).toBe(1)
    expect((await request(id)).status).toBe(503)
  },
  30000,
)

it.skipIf(!rust)('backfills immutable inline snapshots without changing revisions', async () => {
  const { migrateWorkspaceBatch } = await import(
    '../src/modules/storage/services/workspace-migration.service'
  )
  const id = randomUUID()
  await db
    .insert(schema.sandboxSnapshots)
    .values({ userId: owner, workspaceId: id, revision: 1, name: 'old', files: initial })
  expect(await migrateWorkspaceBatch(db)).toEqual({ pendingBefore: 1, migrated: 0 })
  expect(await (await request(id)).json()).toMatchObject({ files: initial })
  expect(await migrateWorkspaceBatch(db, true)).toEqual({ pendingBefore: 1, migrated: 1 })
  expect(await migrateWorkspaceBatch(db, true)).toEqual({ pendingBefore: 0, migrated: 0 })
  expect(await (await request(id)).json()).toMatchObject({ revision: 1, files: initial })
})

it.skipIf(!rust)('preserves job artifacts and reports a failed snapshot write', async () => {
  const id = await space()
  const res = await request('', task(id), owner, true)
  const job = (await res.json()) as { id: string }
  const worker: SandboxRunner = {
    ...runner,
    programmers: [owner],
    run: async () => {
      process.env.SHADOW_WORKSPACE_BUCKET = 'unavailable-' + randomUUID()
      return {
        stdout: '',
        stderr: '',
        exitCode: 0,
        error: null,
        files: [{ name: 'counter', content: '2' }],
      }
    },
  }
  try {
    await processJob(db, worker)
  } finally {
    process.env.SHADOW_WORKSPACE_BUCKET = bucket
  }
  expect(await (await call(job.id)).json()).toMatchObject({
    status: 'succeeded',
    writeStatus: 'storage_error',
  })
  expect((await call(job.id + '/artifact')).status).toBe(200)
  expect(await (await request(id)).json()).toMatchObject({ revision: 1, files: initial })
})

function fileRequest(
  id: string,
  revision: number,
  path: string,
  method = 'GET',
  body?: Uint8Array,
  user = owner,
) {
  return workspaces.request(
    '/' + id + '/file?revision=' + revision + '&path=' + encodeURIComponent(path),
    {
      method,
      headers: { Authorization: 'Bearer ' + deviceToken(user) },
      body: body as BodyInit | undefined,
    },
  )
}
it.skipIf(!rust)(
  'transfers binary paths and enforces quota across retained revisions',
  async () => {
    const id = await space()
    const path = '素材/scene 1/test.bin'
    const data = Uint8Array.of(255, 0, 2, 3)
    expect((await fileRequest(id, 1, '../bad', 'PUT', data)).status).toBe(400)
    expect((await fileRequest(id, 1, path, 'PUT', data, other)).status).toBe(404)
    expect((await fileRequest(id, 1, path, 'PUT', data)).status).toBe(200)
    expect((await fileRequest(id, 2, '素材', 'PUT', data)).status).toBe(409)
    expect((await fileRequest(id, 1, path)).status).toBe(404)
    expect(new Uint8Array(await (await fileRequest(id, 2, path)).arrayBuffer())).toEqual(data)
    const quota = (await (await request('quota/usage')).json()) as { bytes: number }
    const previous = process.env.SHADOW_WORKSPACE_QUOTA_BYTES
    process.env.SHADOW_WORKSPACE_QUOTA_BYTES = String(quota.bytes + 3)
    try {
      const results = await Promise.all([
        fileRequest(id, 2, path, 'PUT', Uint8Array.of(1, 2, 3, 4)),
        fileRequest(id, 2, path, 'PUT', data),
      ])
      expect([409, 413]).toContain(results[0].status)
      expect(results[1].status).toBe(200)
      expect((await fileRequest(id, 3, path, 'PUT', Uint8Array.of(1, 2, 3, 4))).status).toBe(413)
      expect((await fileRequest(id, 3, path, 'DELETE')).status).toBe(200)
      expect((await fileRequest(id, 4, path)).status).toBe(404)
      expect((await fileRequest(id, 2, path)).status).toBe(200)
    } finally {
      if (previous === undefined) delete process.env.SHADOW_WORKSPACE_QUOTA_BYTES
      else process.env.SHADOW_WORKSPACE_QUOTA_BYTES = previous
    }
  },
)
it.skipIf(!rust || !process.env.SHADOW_TEST_RUNTIME)(
  'streams 51 MiB through RustFS and into a clean container',
  async () => {
    const id = await space()
    const data = new Uint8Array(51 * 1024 * 1024)
    data[data.length - 1] = 255
    const result = await fileRequest(id, 1, 'deep/sub/file.bin', 'PUT', data)
    expect(result.status).toBe(200)
    const response = await fileRequest(id, 2, 'deep/sub/file.bin')
    expect(response.status).toBe(200)
    let size = 0
    for await (const block of response.body!) {
      size += block.length
    }
    expect(size).toBe(data.length)
    const submitted = await request(
      '',
      {
        ...task(id, 2),
        timeoutSeconds: 45,
        outputs: ['reports/size'],
        input:
          "from pathlib import Path; p=Path('deep/sub/file.bin'); assert p.read_bytes()[-1]==255; Path('reports').mkdir(); Path('reports/size').write_text(str(p.stat().st_size))",
      },
      owner,
      true,
    )
    expect(submitted.status).toBe(202)
    const job = (await submitted.json()) as { id: string }
    await processJob(db, await dockerSandboxRunner(process.env.SHADOW_TEST_RUNTIME!, [owner]))
    expect(await (await call(job.id)).json()).toMatchObject({
      status: 'succeeded',
      writeStatus: 'saved',
    })
    expect(await (await call(job.id + '/artifact')).json()).toEqual({
      files: [{ name: 'reports/size', content: String(size) }],
    })
    expect(await (await request(id)).json()).toMatchObject({
      revision: 3,
      objects: [{ name: 'deep/sub/file.bin', bytes: size }],
    })
  },
  120000,
)

it.skipIf(!rust)(
  'collects expired history and orphans but protects queued revisions and shared blobs',
  async () => {
    const { collectWorkspaceStorage } = await import(
      '../src/modules/storage/services/workspace-gc.service'
    )
    const id = await space()
    const body = Uint8Array.of(181, 134, 221)
    expect((await fileRequest(id, 1, 'old.bin', 'PUT', body)).status).toBe(200)
    const queued = await request('', task(id.toUpperCase(), 2), owner, true)
    const job = (await queued.json()) as { id: string }
    expect((await fileRequest(id, 2, 'old.bin', 'DELETE')).status).toBe(200)
    const future = Date.now() + 86400000 * 40
    await collectWorkspaceStorage(db, future)
    expect((await request(id + '?revision=1')).status).toBe(404)
    expect(new Uint8Array(await (await fileRequest(id, 2, 'old.bin')).arrayBuffer())).toEqual(body)
    expect((await call(job.id + '/cancel')).status).toBe(200)
    const report = await collectWorkspaceStorage(db, future)
    expect(report.objects).toBeGreaterThanOrEqual(1)
    expect((await request(id + '?revision=2')).status).toBe(404)
    expect(await (await request(id)).json()).toMatchObject({ revision: 3, files: initial })
    expect(await collectWorkspaceStorage(db, future)).toEqual({ revisions: 0, objects: 0 })
  },
  60000,
)

it.skipIf(!rust || !process.env.SHADOW_TEST_RUNTIME)(
  'writes generated binary artifacts back into nested paths',
  async () => {
    const id = await space()
    const submitted = await request(
      '',
      {
        ...task(id),
        outputs: ['gen/blob.bin'],
        input:
          "from pathlib import Path; Path('gen').mkdir(); Path('gen/blob.bin').write_bytes(bytes([0,255,1])*30000)",
      },
      owner,
      true,
    )
    const job = (await submitted.json()) as { id: string }
    await processJob(db, await dockerSandboxRunner(process.env.SHADOW_TEST_RUNTIME!, [owner]))
    expect(await (await call(job.id)).json()).toMatchObject({
      status: 'succeeded',
      writeStatus: 'saved',
    })
    const response = await fileRequest(id, 2, 'gen/blob.bin')
    const content = new Uint8Array(await response.arrayBuffer())
    expect(content.length).toBe(90000)
    expect(content.slice(0, 3)).toEqual(Uint8Array.of(0, 255, 1))
  },
  30000,
)

it('pages immutable workspace versions and restores a dotfile using a guarded new revision', async () => {
  const created = await request('', {
    name: 'hidden',
    files: [{ name: '.config/settings', content: 'first' }],
  })
  const { workspaceId: id } = (await created.json()) as { workspaceId: string }
  expect((await request(id, { revision: 1, files: [] })).status).toBe(200)
  expect(await (await request(id + '/history?limit=1')).json()).toMatchObject({
    items: [{ revision: 2 }],
    next: 2,
  })
  expect(await (await request(id + '/history?before=2')).json()).toMatchObject({
    items: [{ revision: 1 }],
    next: null,
  })
  expect(await (await request(id + '/history', undefined, other)).json()).toEqual({
    items: [],
    next: null,
  })
  const restore = (userId = owner) =>
    workspaces.request('/' + id + '/restore', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + deviceToken(userId),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ revision: 2, from: 1 }),
    })
  expect((await restore(other)).status).toBe(404)
  const both = await Promise.all([restore(), restore()])
  expect(both.map((r) => r.status).sort()).toEqual([201, 409])
  expect(await (await request(id)).json()).toMatchObject({
    revision: 3,
    files: [{ name: '.config/settings', content: 'first' }],
  })
  expect(await (await request(id + '?revision=2')).json()).toMatchObject({ files: [] })
})

const samples = Number(process.env.SHADOW_SANDBOX_SAMPLES ?? 0)
it.skipIf(!process.env.SHADOW_TEST_RUNTIME || !samples)(
  'measures warm Docker sandbox launch through durable artifact retrieval',
  async () => {
    const runner = await dockerSandboxRunner(process.env.SHADOW_TEST_RUNTIME!, [owner])
    const timings: { node: number[]; python: number[] } = { node: [], python: [] }
    for (let i = 0; i < samples; i++) {
      for (const task of ['node', 'python'] as const) {
        const input =
          task === 'node'
            ? "import fs from 'node:fs';fs.copyFileSync('in.txt','out.txt')"
            : "import shutil; shutil.copyfile('in.txt','out.txt')"
        const start = Date.now()
        const request = await code(task, input)
        expect(request.status).toBe(202)
        const { id } = (await request.json()) as { id: string }
        expect(await processJob(db, runner)).toBe(true)
        expect(await (await call(id + '/artifact')).json()).toEqual({
          files: [{ name: 'out.txt', content: '虾豆' }],
        })
        timings[task].push(Date.now() - start)
      }
    }
    process.stdout.write('sandbox-ms ' + JSON.stringify(timings) + '\n')
  },
  Math.max(30000, samples * 30000),
)

it.each([
  true,
  false,
])('reaps a lost runner from another host and defers only its physical cleanup, cancelled=%s', async (cancel) => {
  const id = await submit()
  const abandoned = await claimJob(db, runner.id)
  expect(abandoned?.id).toBe(id)
  if (cancel) await call(id + '/cancel')
  expect(await reapAbandonedJobs(db)).toBe(0)
  await db.update(jobs).set({ leaseUntil: sql`now()-interval '1 second'` }).where(eq(jobs.id, id))
  expect((await Promise.all([reapAbandonedJobs(db), reapAbandonedJobs(db)])).sort()).toEqual([0, 1])
  const remove = vi.fn(runner.remove),
    run = vi.fn(runner.run)
  const [result] = await db.select().from(jobs).where(eq(jobs.id, id))
  expect(result).toMatchObject({
    status: cancel ? 'cancelled' : 'timed_out',
    artifact: null,
    lease: null,
    leaseUntil: null,
    input: null,
    cleanupRequestedAt: expect.any(Date),
  })
  await processJob(db, { id: 'foreign', remove, run })
  expect(remove).not.toHaveBeenCalled()
  await processJob(db, { ...runner, remove, run })
  await processJob(db, { ...runner, remove, run })
  expect(remove).toHaveBeenCalledExactlyOnceWith(id)
  expect(run).not.toHaveBeenCalled()
})

it('fences a late result before it can publish a new workspace revision, even without another worker', async () => {
  const workspace = await space()
  const { id } = (await (await request('', task(workspace), owner, true)).json()) as { id: string }
  await processJob(db, {
    ...runner,
    programmers: [owner],
    run: async () => {
      await db
        .update(jobs)
        .set({ leaseUntil: sql`clock_timestamp()-interval '1 second'` })
        .where(eq(jobs.id, id))
      return {
        stdout: '',
        stderr: '',
        exitCode: 0,
        error: null,
        files: [{ name: 'counter', content: '999' }],
      }
    },
  })
  expect(await reapAbandonedJobs(db)).toBe(1)
  expect(await (await call(id)).json()).toMatchObject({ status: 'timed_out', writeStatus: null })
  expect(await (await request(workspace)).json()).toMatchObject({ revision: 1, files: initial })
})

it.skipIf(!process.env.SHADOW_TEST_RUNTIME)(
  'enforces a guest deadline without a worker abort or remove call',
  async () => {
    const docker = await dockerSandboxRunner(process.env.SHADOW_TEST_RUNTIME!, [owner])
    const id = randomUUID()
    const list = (flag: string) =>
      execFileSync('docker', ['ps', flag, '--filter', 'label=shadow.job=' + id], {
        encoding: 'utf8',
      }).trim()
    const guard = AbortSignal.timeout(10000)
    const start = Date.now()
    const result = docker.run(
      id,
      {
        task: 'node',
        input: JSON.stringify({ source: 'while(true){}', files: [], outputs: [] }),
        timeoutMs: 1500,
      },
      guard,
    )
    const rejected = expect(result).rejects.toThrow()
    try {
      await vi.waitFor(() => expect(list('-q')).not.toBe(''), { timeout: 5000, interval: 100 })
      await rejected
      expect(guard.aborted).toBe(false)
      expect(Date.now() - start).toBeGreaterThanOrEqual(1400)
      await vi.waitFor(() => expect(list('-aq')).toBe(''), { timeout: 3000 })
    } finally {
      await docker.remove(id)
    }
  },
  20000,
)

it('keeps job receipts after queue or result expiry while scrubbing source and output', async () => {
  const ignored = await submit()
  await db
    .update(jobs)
    .set({ queueUntil: sql`now()-interval '1 second'` })
    .where(eq(jobs.id, ignored))
  expect(await claimJob(db, runner.id)).toBeUndefined()
  await reapAbandonedJobs(db)
  const [row] = await db.select().from(jobs).where(eq(jobs.id, ignored))
  expect(row).toMatchObject({ status: 'timed_out', input: null, startedAt: null })
  const key = randomUUID()
  const { id } = (await (await call('', owner, key)).json()) as { id: string }
  await processJob(db, runner)
  expect(await (await call(id)).json()).toMatchObject({
    status: 'succeeded',
    queueUntil: expect.any(String),
    artifactExpiresAt: expect.any(String),
  })
  await db
    .update(jobs)
    .set({ artifactExpiresAt: sql`now()-interval '1 second'` })
    .where(eq(jobs.id, id))
  expect((await call(id + '/artifact')).status).toBe(410)
  expect((await call(id + '/logs', other)).status).toBe(404)
  await reapAbandonedJobs(db)
  const [discarded] = await db.select().from(jobs).where(eq(jobs.id, id))
  expect(discarded).toMatchObject({ artifact: null, artifactBytes: 0, status: 'succeeded' })
  expect((await call(id + '/logs')).status).toBe(410)
  expect(await (await call('', owner, key)).json()).toMatchObject({ id, status: 'succeeded' })
})
it('serializes owner admission and limits concurrent claims across daemons without rejecting a retry', async () => {
  const key = randomUUID()
  const first = await call('', owner, key)
  expect(first.status).toBe(202)
  const submitted = await Promise.all(
    Array.from({ length: 34 }, () => call('', owner, randomUUID())),
  )
  expect(submitted.filter((r) => r.status === 429)).toHaveLength(3)
  expect((await call('', owner, key)).status).toBe(200)
  expect((await call('', owner, key, 'change')).status).toBe(409)
  const claims = await Promise.all(Array.from({ length: 6 }, (_, i) => claimJob(db, 'test-' + i)))
  expect(claims.filter(Boolean)).toHaveLength(2)
  await db
    .update(jobs)
    .set({ queueUntil: sql`now()-interval '1 second'`, leaseUntil: sql`now()-interval '1 second'` })
    .where(sql`status in ('running','queued')`)
  expect(await reapAbandonedJobs(db)).toBe(2)
}, 15000)
