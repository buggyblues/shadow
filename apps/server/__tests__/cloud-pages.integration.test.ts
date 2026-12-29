import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { serve } from '@hono/node-server'
import { ShadowClient } from '@shadowob/sdk'
import { installComputeOwners } from './fixtures/compute-owners'
import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/postgres-js'
import { Hono } from 'hono'
import postgres from 'postgres'
import { afterAll, beforeAll, expect, it } from 'vitest'
import * as schema from '../src/db/schema'
import { installWorkspaceAccounting } from './fixtures/workspace-accounting'

process.env.JWT_SECRET ??= 'test-cloud-pages'
const { createComputerControlHandler } = await import(
  '../src/modules/compute/routes/computer-control.handler'
)
const { createHostingHandler } = await import(
  '../src/modules/agents/routes/harness-hosting.handler'
)
const { createSandboxWorkspaceHandler } = await import(
  '../src/modules/storage/routes/sandbox-workspace.handler'
)
const { deviceToken, withDevices } = await import('./fixtures/compute-auth')

const ns = 'test_cloud_pages_' + randomUUID().replaceAll('-', '')
const client = postgres(
  process.env.DATABASE_URL ?? 'postgresql://shadow:shadow@127.0.0.1:5432/shadow',
  {
    connection: { search_path: ns },
    max: 3,
    onnotice: () => {},
  },
)
const db = drizzle(client, { schema })
const owner = randomUUID(),
  peer = randomUUID()
const keys = Array.from({ length: 103 }, () => randomUUID()).sort()
const allowed = owner + ',' + peer
const api = new Hono().basePath('/api/cloud')
api.route('/sandbox-workspaces', withDevices(db, createSandboxWorkspaceHandler(db, allowed)))
api.route('/hostings', withDevices(db, createHostingHandler(db, allowed)))
api.route('/computers', withDevices(db, createComputerControlHandler(db, allowed, '')))
const get = (path: string, userId = owner) =>
  api.request('/api/cloud' + path, {
    headers: { Authorization: 'Bearer ' + deviceToken(userId) },
  })
const page = async <T>(path: string) => {
  const res = await get(path)
  expect(res.status).toBe(200)
  return (await res.json()) as T
}
beforeAll(async () => {
  await client.unsafe('create schema ' + ns)
  await installComputeOwners(client, owner, peer)
  for (const table of [
    'sandbox_snapshots',
    'cloud_harness_checkpoints',
    'cloud_sandbox_jobs',
    'cloud_hostings',
    'cloud_hosting_revisions',
    'cloud_harness_leases',
    'cloud_harness_nodes',
    'cloud_studio_hostings',
    'cloud_computers',
    'cloud_workstations',
    'cloud_computer_drives',
    'cloud_drive_plans',
  ]) {
    await client`create table ${client(table)} (like public.${client(table)} including all)`
  }
  await installWorkspaceAccounting(client)
  await db.insert(schema.sandboxSnapshots).values(
    keys.flatMap((workspaceId) =>
      [1, 2].map((revision) => ({
        userId: owner,
        name: 'private-' + revision,
        workspaceId,
        revision,
        files: [{ name: 'file', content: 'shared' }],
      })),
    ),
  )
  await db.insert(schema.cloudComputers).values(
    keys.map((workspaceId, i) => ({
      publicId: workspaceId,
      userId: owner,
      workspaceId,
      requestKey: workspaceId,
      requestDigest: 'test',
      destroyedAt: i === 1 ? new Date() : null,
    })),
  )
  await db.insert(schema.sandboxJobs).values(
    keys.slice(0, 4).flatMap((workspaceId) =>
      Array.from({ length: 13 }, (_, i) => ({
        userId: owner,
        task: 'node' as const,
        workspace: { workspaceId: workspaceId.toUpperCase(), revision: 1, writeBack: false },
        timeoutSeconds: 10,
        requestKey: randomUUID(),
        digest: 'test',
        input: 'secret-input',
        createdAt: new Date(1700000000000 + i * 1000),
        status:
          i === 0 ? ('queued' as const) : i === 1 ? ('running' as const) : ('succeeded' as const),
      })),
    ),
  )
  // Distinct PostgreSQL microseconds within a single JS millisecond, plus exact ties.
  await client`insert into cloud_hostings(id,user_id,name,created_at)
    select id::uuid,${owner},'test','2026-01-10 10:00:00Z'::timestamptz + (n%3)*interval '1 microsecond'
    from unnest(${keys}::text[]) with ordinality as i(id,n)`
  await client`insert into cloud_hosting_revisions(hosting_id,revision,release)
    select ${keys[0]!},i,'{}'::jsonb from generate_series(1,103) i`
})
afterAll(async () => {
  await client.unsafe('drop schema if exists ' + ns + ' cascade')
  await client.end()
})

it('returns the same bounded page for a default and an explicit workspace read', async () => {
  const first = await page<{
    items: Array<{ workspaceId: string; revision: number }>
    next: string | null
  }>('/sandbox-workspaces')
  expect(first).toEqual(await page('/sandbox-workspaces?limit=30'))
  expect(first.items).toHaveLength(30)
  expect(first.items.every((row) => row.revision === 2)).toBe(true)
  expect(first.next).toBe(keys[29])
  const last = await page<typeof first>('/sandbox-workspaces?limit=100&cursor=' + first.next)
  expect(last.items.map((row) => row.workspaceId)).toEqual(keys.slice(30))
  expect(last.next).toBeNull()
  expect(await (await get('/sandbox-workspaces?limit=1', peer)).json()).toEqual({
    items: [],
    next: null,
  })
})

it('uses precise creation timestamps and a UUID tie-breaker across pages, and pages revisions independently', async () => {
  const first = await page<{ items: { id: string }[]; next: string | null }>('/hostings')
  const rows = first.items
  const rest = await page<typeof first>('/hostings?limit=100&cursor=' + first.next)
  expect(rows).toHaveLength(30)
  expect(rest.next).toBeNull()
  expect(await page('/hostings?limit=30')).toEqual(first)
  expect(await page('/hostings?cursor=' + first.next)).toMatchObject({
    items: rest.items.slice(0, 30),
  })
  const all =
    await client`select id from cloud_hostings where user_id=${owner} order by created_at desc,id desc`
  expect([...rows, ...rest.items].map((host) => host.id)).toEqual(all.map((host) => host.id))
  const detail = await page<{ revisions: { revision: number }[]; next: number }>(
    '/hostings/' + keys[0],
  )
  expect(detail.revisions).toHaveLength(30)
  expect(detail.next).toBe(74)
  for (const invalid of ['0', '-1', '1.2', '1e1', '2147483648', '04', first.next!]) {
    expect((await get('/hostings/' + keys[0] + '?cursor=' + invalid)).status).toBe(400)
  }
  const end = await page<typeof detail>('/hostings/' + keys[0] + '?cursor=74&limit=100')
  expect(end.revisions.map((row) => row.revision)).toEqual(
    Array.from({ length: 73 }, (_, i) => 73 - i),
  )
  expect(end.next).toBeNull()
  expect((await get('/hostings/' + keys[0] + '?cursor=4', peer)).status).toBe(404)
})

it('reads jobs and live machines for the displayed workspaces only and excludes destroyed receipts', async () => {
  type View = {
    next: string | null
    usage: { bytes: number; versions: number }
    computers: Array<{
      workspace: { workspaceId: string; revision: number }
      jobs: Array<{ status: string; workspace: { workspaceId: string } }>
    }>
  }
  expect(await page<View>('/computers')).toEqual(await page<View>('/computers?limit=30'))
  const first = await page<View>('/computers?limit=2')
  expect(first.computers.map((c) => c.workspace.workspaceId)).toEqual([keys[0], keys[2]])
  expect(first.next).toBe(keys[2])
  expect(first.usage).toMatchObject({ bytes: 6, versions: 206 })
  for (const computer of first.computers) {
    expect(computer.workspace.revision).toBe(2)
    expect(computer.jobs).toHaveLength(7)
    expect(
      computer.jobs.every(
        (j) => j.workspace.workspaceId.toLowerCase() === computer.workspace.workspaceId,
      ),
    ).toBe(true)
    expect(computer.jobs.slice(-2).map((j) => j.status)).toEqual(['running', 'queued'])
    expect(JSON.stringify(computer.jobs)).not.toContain('secret-input')
  }
  const second = await page<View>('/computers?cursor=' + first.next + '&limit=100')
  expect(second.computers).toHaveLength(100)
  expect(second.next).toBeNull()
  expect(await (await get('/computers?limit=2', peer)).json()).toMatchObject({
    computers: [],
    next: null,
    usage: { bytes: 0 },
  })
})

it('rejects malformed cursors and oversized result requests', async () => {
  for (const path of ['/computers', '/sandbox-workspaces', '/hostings', '/hostings/' + keys[0]]) {
    for (const query of [
      '?limit=',
      '?cursor=',
      '?limit=01',
      '?limit=0',
      '?limit=101',
      '?limit=1e1',
      '?offset=1',
      '?limit=5&limit=5',
      '?cursor=bad',
      '?cursor=4&cursor=5',
    ])
      expect((await get(path + query)).status).toBe(400)
  }
})

it('reads every visible resource once across the SDK page boundary', async () => {
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: api.fetch })
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing address')
    const origin = `http://127.0.0.1:${address.port}`
    const bearer = deviceToken(owner)
    const sdk = new ShadowClient(origin, bearer)
    const sorted =
      await client`select id from cloud_hostings where user_id=${owner} order by created_at desc,id desc`
    const expected = {
      workspaces: keys,
      computers: keys.filter((_, i) => i !== 1),
      hostings: sorted.map((row) => row.id),
      revisions: Array.from({ length: 103 }, (_, i) => 103 - i),
    }
    expect({
      workspaces: (await sdk.listSandboxWorkspaces()).map((row) => row.workspaceId),
      computers: (await sdk.getComputerControl()).computers.map((row) => row.workspace.workspaceId),
      hostings: (await sdk.listHostings()).map((row) => row.id),
      revisions: (await sdk.getHosting(keys[0]!)).revisions.map((row) => row.revision),
    }).toEqual(expected)
    if (process.env.SHADOW_TEST_PYTHON !== '1') return
    const cwd = resolve(import.meta.dirname, '../../../packages/sdk-python')
    const result = await new Promise<string>((done, reject) => {
      const child = execFile(
        'python3',
        ['-B', 'tests/cloud_pages_loopback.py'],
        {
          cwd,
          timeout: 18000,
          env: { PATH: process.env.PATH, HOME: process.env.HOME, NO_PROXY: '*', PYTHONPATH: cwd },
        },
        (err, stdout) => (err ? reject(err) : done(stdout)),
      )
      child.stdin!.end(JSON.stringify({ origin, bearer, hosting: keys[0] }))
    })
    expect(JSON.parse(result)).toEqual(expected)
  } finally {
    await new Promise<void>((done) => server.close(() => done()))
  }
}, 25000)
