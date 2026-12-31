import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import * as schema from '../src/db/schema'
import { runtimeLimits, standard, stateMount } from '../src/lib/computer-runtime'
import { harnessCatalog } from '../src/lib/harness-contract'
import { type HarnessDocker, harnessDocker } from '../src/lib/harness-docker'
import {
  bindingDigest,
  deployment,
  provision,
  selectBinding,
  volumeIdentity,
} from '../src/lib/workload-binding'
import { encodeSnapshot, workspaceClient } from '../src/lib/workspace-objects'
import {
  checkpointVolume,
  checkpointWorker,
  latestCheckpoint,
  publishCheckpoint,
} from '../src/modules/agents/services/harness-checkpoint.service'
import { reconcileHosting } from '../src/modules/agents/services/harness-hosting.service'
import { recoverHosting } from '../src/modules/agents/services/harness-recovery.service'
import {
  advertise,
  offerKey,
  placeWorker,
  pulseWorkers,
  renewLease,
} from '../src/modules/agents/services/harness-scheduler.service'
import { collectWorkspaceStorage } from '../src/modules/storage/services/workspace-gc.service'
import { installComputeOwners } from './fixtures/compute-owners'
import { installWorkspaceAccounting } from './fixtures/workspace-accounting'

process.env.JWT_SECRET ??= 'test-harness-only'
const { createHostingHandler } = await import(
  '../src/modules/agents/routes/harness-hosting.handler'
)
const { deviceToken, withDevices } = await import('./fixtures/compute-auth')
const ns = 'test_host_' + randomUUID().replaceAll('-', '')
const client = postgres(
  process.env.DATABASE_URL ?? 'postgresql://shadow:shadow@127.0.0.1:5432/shadow',
  { connection: { search_path: ns } },
)
const db = drizzle(client, { schema })
const hosts = schema.hostings
const owner = randomUUID()
const other = randomUUID()
const computerOwner = randomUUID()
const image = process.env.SHADOW_TEST_HARNESS
const imageId = image
  ? execFileSync('docker', ['image', 'inspect', '--format', '{{.Id}}', image], {
      encoding: 'utf8',
    }).trim()
  : 'sha256:' + 'a'.repeat(64)
const catalog = harnessCatalog(
  JSON.stringify(
    ['probe', 'second'].map((releaseId) => ({
      releaseId,
      harnessId: 'shadow-probe',
      harnessVersion: '1.0.0',
      sdkVersion: 'probe-1',
      imageId,
    })),
  ),
)
const visitor = randomUUID()
const app = withDevices(db, createHostingHandler(db, owner + ',' + other, catalog))
function request(path: string, data?: unknown, userId = owner, key: string = randomUUID()) {
  return app.request('/' + path, {
    method: data ? 'POST' : 'GET',
    headers: {
      Authorization: 'Bearer ' + deviceToken(userId),
      'Content-Type': 'application/json',
      'Idempotency-Key': key,
    },
    body: data ? JSON.stringify(data) : undefined,
  })
}
async function create() {
  const res = await request('', { name: 'test', releaseId: 'probe' })
  expect(res.status).toBe(202)
  return ((await res.json()) as { hostingId: string }).hostingId
}
async function view(id: string) {
  return (await request(id)).json()
}
async function tick(id: string, runtime: HarnessDocker) {
  await db.update(hosts).set({ nextCheck: sql`now()-interval '1 hour'` }).where(eq(hosts.id, id))
  expect(await reconcileHosting(db, runtime, catalog)).toBe(true)
}
const rust = process.env.SHADOW_TEST_RUSTFS === '1' ? workspaceClient() : null
const bucket = 'shadow-test-' + randomUUID()
beforeAll(async () => {
  vi.stubEnv('SHADOW_WORKSPACE_BUCKET', rust ? bucket : '')
  if (rust) await rust.makeBucket(bucket)
  await client.unsafe('create schema ' + ns)
  await installComputeOwners(client, owner, other, computerOwner, visitor)
  for (const table of [
    'cloud_workstations',
    'cloud_computer_drives',
    'cloud_drive_plans',
    'cloud_compute_allocations',
    'cloud_access_nodes',
    'cloud_computers',
    'cloud_agent_turns',
    'cloud_agent_triggers',
    'cloud_application_sessions',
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
it('isolates owners, replays receipts and serializes competing releases', async () => {
  expect((await app.request('/')).status).toBe(401)
  expect((await request('', undefined, visitor)).status).toBe(403)
  expect((await request('', { name: 'x', releaseId: 'unknown' })).status).toBe(400)
  const data = { name: 'demo', releaseId: 'probe' }
  const [a, b] = await Promise.all([
    request('', data, owner, 'same'),
    request('', data, owner, 'same'),
  ])
  expect([a.status, b.status].sort()).toEqual([200, 202])
  const receipt = (await a.json()) as { hostingId: string }
  expect(await b.json()).toEqual(receipt)
  expect((await request('', { ...data, name: 'other' }, owner, 'same')).status).toBe(409)
  const id = receipt.hostingId
  expect((await request(id, undefined, other)).status).toBe(404)
  expect((await request(id + '/actions', { action: 'start', generation: 1 }, other)).status).toBe(
    404,
  )
  const publish = () => request(id + '/revisions', { generation: 1, releaseId: 'second' })
  expect((await Promise.all([publish(), publish()])).map((r) => r.status).sort()).toEqual([
    202, 409,
  ])
  expect(await view(id)).toMatchObject({
    generation: 2,
    revision: 2,
    desired: 'stopped',
    ready: false,
  })
  await db.delete(hosts).where(eq(hosts.id, id))
})
it('does not replace an active worker before it drains or accept stale heartbeats', async () => {
  const id = await create()
  await request(id + '/actions', { action: 'start', generation: 1 })
  const runtime: HarnessDocker = {
    daemon: 'fake',
    inspect: async () => ({ cid: 'test', image: imageId, running: true, revision: 1 }),
    preflight: vi.fn(async () => {}),
    start: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
    check: async (_, drain) => ({
      protocol: 1,
      harnessId: 'shadow-probe',
      harnessVersion: '1.0.0',
      sdkVersion: 'probe-1',
      accepting: !drain,
      active: 1,
    }),
  }
  await tick(id, runtime)
  expect(await view(id)).toMatchObject({ ready: true })
  await db
    .update(hosts)
    .set({ heartbeatAt: sql`now()-interval '1 minute'` })
    .where(eq(hosts.id, id))
  expect(await view(id)).toMatchObject({ status: 'stale', ready: false })
  await request(id + '/revisions', { generation: 2, releaseId: 'second' })
  await tick(id, runtime)
  expect(await view(id)).toMatchObject({ status: 'draining', ready: false, observedRevision: 1 })
  runtime.check = async () => {
    throw Error('unreachable')
  }
  for (let i = 0; i < 3; i++) await tick(id, runtime)
  expect(runtime.remove).not.toHaveBeenCalled()
  expect(runtime.start).not.toHaveBeenCalled()
  await db.delete(hosts).where(eq(hosts.id, id))
})
it.skipIf(!image)(
  'supervises a persistent Docker process through crash, rollout, rollback, drain and stop',
  async () => {
    const id = await create()
    const docker = await harnessDocker()
    const action = async (generation: number, action: string, revision?: number) =>
      expect((await request(id + '/actions', { generation, action, revision })).status).toBe(202)
    async function ready(revision: number) {
      await tick(id, docker)
      expect(await view(id)).toMatchObject({ status: 'starting', ready: false })
      // tick() bypasses the supervisor's startup interval. Wait for the
      // fixture to actually listen before forcing an early health check.
      const current = await docker.inspect(id)
      if (!current) throw Error('Missing probe container')
      await expect
        .poll(() => docker.check(current.cid, false).catch(() => null), {
          timeout: 5000,
          interval: 100,
        })
        .toMatchObject({ accepting: true })
      await tick(id, docker)
      expect(await view(id)).toMatchObject({
        status: 'ready',
        ready: true,
        observedRevision: revision,
      })
    }
    try {
      await action(1, 'start')
      await ready(1)
      const first = await docker.inspect(id)
      await tick(id, docker)
      expect((await docker.inspect(id))?.cid).toBe(first?.cid)
      execFileSync('docker', ['kill', first!.cid])
      await tick(id, docker)
      expect(await view(id)).toMatchObject({ status: 'failed', ready: false })
      await ready(1)
      expect((await docker.inspect(id))?.cid).not.toBe(first?.cid)
      expect(
        (await request(id + '/revisions', { generation: 2, releaseId: 'second' })).status,
      ).toBe(202)
      await ready(2)
      await action(3, 'rollback', 1)
      await ready(1)
      await action(4, 'drain')
      await tick(id, docker)
      expect(await docker.inspect(id)).toBeNull()
      expect(await view(id)).toMatchObject({ desired: 'stopped', status: 'stopped' })
      await action(5, 'start')
      await ready(1)
      await action(6, 'stop')
      await tick(id, docker)
      expect(await docker.inspect(id)).toBeNull()
    } finally {
      const current = await docker.inspect(id)
      if (current) await docker.remove(current.cid)
    }
  },
  120000,
)

it('pins a service to one daemon before launch and stops it on account revocation', async () => {
  const id = await create()
  await request(id + '/actions', { generation: 1, action: 'start' })
  const runtime: HarnessDocker = {
    daemon: 'one',
    inspect: async () => null,
    preflight: async () => {},
    start: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
    check: vi.fn(),
  }
  const claims = await Promise.all([
    reconcileHosting(db, runtime, catalog),
    reconcileHosting(db, runtime, catalog),
  ])
  expect(claims.filter(Boolean)).toHaveLength(1)
  expect(runtime.start).toHaveBeenCalledOnce()
  await db.update(hosts).set({ nextCheck: sql`now()` }).where(eq(hosts.id, id))
  expect(await reconcileHosting(db, { ...runtime, daemon: 'two' }, catalog)).toBe(false)
  runtime.inspect = async () => ({ cid: 'owned', image: imageId, running: true, revision: 1 })
  expect(await reconcileHosting(db, runtime, catalog, new Set())).toBe(true)
  expect(runtime.remove).toHaveBeenCalledWith('owned')
  expect(await view(id)).toMatchObject({ ready: false, desired: 'stopped' })
})

it('streams only the pinned workspace revision and resumes without fetching a deleted snapshot', async () => {
  const b = {
    hostingId: randomUUID(),
    userId: owner,
    workspaceId: randomUUID(),
    revision: 1,
    visibilityScope: 'project/example',
    project: 'example',
    agentId: 'bot',
    url: 'https://studio.example.org',
    network: 'shadow-ninoid-test',
    model: 'example',
    provider: 'deepseek-harness' as const,
    apiKey: 'model-secret',
    agentToken: 'bot-secret',
    releaseId: 'v1',
    imageId,
  }
  const content = '初始内容'
  await db.insert(schema.sandboxSnapshots).values(
    [1, 2].map((revision) => ({
      userId: owner,
      workspaceId: b.workspaceId,
      revision,
      name: 'source',
      files: [{ name: 'dir/file', content: revision === 1 ? content : 'other' }],
    })),
  )
  async function read(userId: string, existing = false) {
    const chunks: Buffer[] = []
    for await (const chunk of deployment(db, { ...b, userId }, existing)) chunks.push(chunk)
    const [header, data] = Buffer.concat(chunks).toString().split('\n')
    return { header: JSON.parse(header ?? ''), data }
  }
  expect(await read(owner)).toMatchObject({
    header: {
      identity: volumeIdentity(b),
      config: { provider: 'deepseek-harness' },
      entries: [{ name: 'dir/file', bytes: Buffer.byteLength(content) }],
    },
    data: content + 'END',
  })
  await expect(read(other)).rejects.toThrow()
  await db
    .delete(schema.sandboxSnapshots)
    .where(eq(schema.sandboxSnapshots.workspaceId, b.workspaceId))
  await expect(read(owner)).rejects.toThrow()
  expect(await read(owner, true)).toMatchObject({ header: { entries: [] }, data: 'END' })
})

const workerImage = process.env.SHADOW_TEST_NINOID
it.skipIf(!workerImage)(
  'runs Ninoid v2 turns offline and restores the same scope and runtime owner after replacement',
  async () => {
    if (!workerImage) throw Error('Missing test image')
    const docker = (...args: string[]) =>
      execFileSync('docker', args, { encoding: 'utf8', timeout: 30000 }).trim()
    const runtime = await harnessDocker()
    const b = {
      hostingId: randomUUID(),
      userId: owner,
      workspaceId: randomUUID(),
      revision: 1,
      visibilityScope: 'project/example',
      project: 'example',
      agentId: 'bot',
      url: 'http://127.0.0.1:3801',
      network: 'none',
      model: 'deepseek-v4-flash',
      provider: 'deepseek-harness' as const,
      apiKey: 'model-secret',
      agentToken: 'fixture',
      releaseId: 'v1',
      imageId: docker('image', 'inspect', '--format', '{{.Id}}', workerImage),
    }
    await runtime.preflight({
      imageId: b.imageId,
      releaseId: b.releaseId,
      harnessId: 'ninoid-deepseek',
      harnessVersion: '0.3.0-rc.4',
      sdkVersion: '0.1.41',
    })
    const scope = { hostingId: b.hostingId, userId: b.userId, identity: volumeIdentity(b) }
    const volumes = new Set<string>()
    await db
      .insert(hosts)
      .values({ id: b.hostingId, name: 'leased', userId: owner, desired: 'running' })
    await db.insert(schema.hostingRevisions).values({
      hostingId: b.hostingId,
      revision: 1,
      release: {
        releaseId: b.releaseId,
        imageId: b.imageId,
        harnessId: 'ninoid-deepseek',
        harnessVersion: '0.3.0-rc.4',
        sdkVersion: '0.1.41',
      },
    })
    let oldToken = ''
    const fixture = readFileSync(new URL('./fixtures/ninoid-platform.mjs', import.meta.url), 'utf8')
    await db.insert(schema.sandboxSnapshots).values({
      userId: owner,
      workspaceId: b.workspaceId,
      revision: 1,
      name: 'source',
      ...(await encodeSnapshot(owner, [
        { name: 'dir/file', content: 'seed' },
        { name: 'obsolete', content: 'remove me' },
        ...(rust ? [{ name: 'binary', encoding: 'base64' as const, content: 'AP8B' }] : []),
      ])),
    })
    const shared = rust && process.env.SHADOW_TEST_SHARED === '1'
    if (shared)
      await db.insert(schema.cloudComputers).values({
        userId: owner,
        publicId: b.hostingId,
        workspaceId: b.workspaceId,
        hostingId: b.hostingId,
        seedRevision: 1,
        requestKey: 'shared',
        requestDigest: 'shared',
      })
    let previous: { owner: string; claim: string } | undefined
    try {
      for (const before of ['seed', 'edited']) {
        const daemon = before === 'seed' ? 'host-a' : 'host-b'
        await advertise(db, daemon, 1, { [offerKey(b)]: scope.identity })
        expect(await placeWorker(db, { daemon })).toBe(true)
        const [lease] = await db
          .select()
          .from(schema.harnessLeases)
          .where(eq(schema.harnessLeases.hostingId, b.hostingId))
        if (!lease) throw Error('No worker assigned')
        expect(lease.daemon).toBe(daemon)
        expect(lease.token).not.toBe(oldToken)
        if (oldToken) expect(await renewLease(db, 'host-a', b.hostingId, oldToken)).toBe(false)
        const head = await latestCheckpoint(db, scope)
        const volume = 'shadow-test-' + checkpointVolume(scope.identity, daemon, head)
        if (rust) expect(volumes.has(volume)).toBe(false)
        const managed = rust && before === 'edited'
        if (!managed) volumes.add(volume)
        const location = { ...scope, daemon, volume }
        const cid = docker(
          'run',
          '-d',
          '--label',
          'shadow.lease=' + lease.token,
          '--label',
          'shadow.hosting=' + b.hostingId,
          '--network',
          'none',
          '--init',
          '--read-only',
          '--tmpfs',
          '/tmp:rw,noexec,nosuid,nodev,size=256m,uid=1000,gid=1000,mode=0700',
          ...(managed
            ? stateMount(volume, standard.diskMiB)
            : ['--mount', 'type=volume,source=' + volume + ',target=/state']),
          '--user',
          '1000:1000',
          '--cap-drop',
          'ALL',
          '--security-opt',
          'no-new-privileges',
          ...runtimeLimits(standard),
          '--pids-limit',
          '256',
          '--entrypoint',
          'node',
          b.imageId,
          '--input-type=module',
          '-e',
          fixture,
        )
        try {
          await provision(db, cid, b, lease.token)
          const end = Date.now() + 100000
          let draining = false
          while (Date.now() < end) {
            await sleep(1000)
            await pulseWorkers(db, { daemon })
            const state = await runtime.check(cid, false)
            expect(state.harnessId).toBe('ninoid-deepseek')
            if (state.checkpoint) {
              if (before === 'seed' && state.checkpoint.base === 1) {
                const previousQuota = process.env.SHADOW_WORKSPACE_QUOTA_BYTES
                process.env.SHADOW_WORKSPACE_QUOTA_BYTES = '1'
                try {
                  await expect(
                    publishCheckpoint(db, location, state.checkpoint, cid, lease.token),
                  ).rejects.toThrow('quota')
                  expect((await latestCheckpoint(db, scope))?.revision).toBe(1)
                } finally {
                  if (previousQuota === undefined) delete process.env.SHADOW_WORKSPACE_QUOTA_BYTES
                  else process.env.SHADOW_WORKSPACE_QUOTA_BYTES = previousQuota
                }
              }
              await expect(
                publishCheckpoint(db, location, state.checkpoint, cid, randomUUID()),
              ).rejects.toThrow('Worker lease lost')
              const revision = await publishCheckpoint(
                db,
                location,
                state.checkpoint,
                cid,
                lease.token,
              )
              expect(
                await publishCheckpoint(db, location, state.checkpoint, cid, lease.token),
              ).toBe(revision)
              await checkpointWorker(db, location, state.checkpoint, cid, lease.token)
              continue
            }
            if (!draining && state.active === 1) {
              if (before !== 'seed')
                expect(await runtime.check(cid, true)).toMatchObject({
                  accepting: false,
                  active: 1,
                })
              draining = true
            } else if (draining && !state.active) break
          }
          expect(draining).toBe(true)
          if (rust) {
            const saved = await latestCheckpoint(db, scope)
            expect(saved?.revision).toBe(2)
            expect(saved?.daemon).toBe(daemon)
            expect(saved?.manifest.entries.map((e) => e.name)).toEqual([
              'project/binary',
              'project/dir/file',
              'memory/state',
            ])
            if (before === 'seed') {
              const report = await collectWorkspaceStorage(db, Date.now() + 365 * 86400000)
              expect(report.revisions).toBeGreaterThan(0)
            }
            await expect(
              publishCheckpoint(db, location, { ticket: randomUUID(), base: 0 }, cid),
            ).rejects.toThrow('Stale checkpoint')
          }
          expect(docker('exec', cid, 'cat', '/tmp/before')).toBe(before)
          if (rust)
            expect(
              docker(
                'exec',
                cid,
                'sh',
                '-c',
                'base64 /state/current/project/.ninoid-bots/*/project/binary',
              ),
            ).toBe('AP8B')
          const receipt = JSON.parse(docker('exec', cid, 'cat', '/tmp/result'))
          if (previous) {
            expect(receipt.owner).toBe(previous.owner)
            expect(receipt.claim).not.toBe(previous.claim)
          }
          previous = receipt
          if (before === 'seed') {
            // Stop renewing, leave the process running and observe the local fence.
            expect(docker('wait', cid)).toBe('75')
            oldToken = lease.token
            await advertise(db, 'host-b', 1, { [offerKey(b)]: scope.identity })
            expect(await placeWorker(db, { daemon: 'host-b' })).toBe(false)
            await db
              .update(schema.harnessLeases)
              .set({ expiresAt: sql`now()-interval '1 second'` })
              .where(eq(schema.harnessLeases.hostingId, b.hostingId))
            expect(await renewLease(db, daemon, b.hostingId, lease.token)).toBe(false)
          }
          if (shared) {
            const [sharedHead] = await db
              .select()
              .from(schema.sandboxSnapshots)
              .where(eq(schema.sandboxSnapshots.workspaceId, b.workspaceId))
              .orderBy(sql`revision desc`)
            expect(sharedHead?.revision).toBe(2)
            expect(sharedHead?.manifest?.entries.map((e) => e.name).sort()).toEqual([
              'binary',
              'dir/file',
            ])
            if (before === 'seed') {
              // Recreate a pre-0132 installation: only the private checkpoint contains edits.
              await db.execute(
                sql`delete from sandbox_snapshots where workspace_id=${b.workspaceId} and revision=2`,
              )
              await db
                .update(schema.harnessCheckpoints)
                .set({ importProject: true })
                .where(eq(schema.harnessCheckpoints.hostingId, b.hostingId))
            } else expect((await latestCheckpoint(db, scope))?.importProject).toBe(false)
          } else
            await db
              .delete(schema.sandboxSnapshots)
              .where(eq(schema.sandboxSnapshots.workspaceId, b.workspaceId))
        } catch (error) {
          console.error(docker('logs', cid))
          throw error
        } finally {
          await runtime.remove(cid)
        }
      }
    } finally {
      await db.delete(schema.harnessLeases).where(eq(schema.harnessLeases.hostingId, b.hostingId))
      await db.delete(schema.cloudComputers).where(eq(schema.cloudComputers.hostingId, b.hostingId))
      await db.delete(hosts).where(eq(hosts.id, b.hostingId))
      for (const volume of volumes) docker('volume', 'rm', volume)
    }
  },
  250000,
)

it.skipIf(!rust)('fences stale or competing handoffs to a different daemon', async () => {
  const release = {
    releaseId: 'test',
    imageId,
    harnessId: 'ninoid-deepseek',
    harnessVersion: '0.3.0-rc.4',
    sdkVersion: '0.1.41',
  }
  const hostingId = randomUUID()
  const binding = {
    hostingId,
    userId: owner,
    releaseId: release.releaseId,
    imageId,
    workspaceId: randomUUID(),
    revision: 1,
    project: 'proj',
    agentId: 'bot',
    url: 'https://test.example.org',
    visibilityScope: 'project/proj',
    provider: 'deepseek-harness' as const,
    apiKey: 'fake',
    model: 'example',
    agentToken: 'fake',
    network: 'shadow-ninoid-test',
  }
  const dir = await mkdtemp(join(tmpdir(), 'hosting-test-'))
  const path = join(dir, 'bindings')
  const prev = process.env.SHADOW_NINOID_BINDINGS_FILE
  try {
    await writeFile(path, JSON.stringify([binding]), { mode: 0o600 })
    process.env.SHADOW_NINOID_BINDINGS_FILE = path
    await db.insert(hosts).values({
      id: hostingId,
      userId: owner,
      name: 'recovery',
      daemon: 'source',
      desired: 'running',
      phase: 'ready',
      heartbeatAt: new Date(),
    })
    await db.insert(schema.hostingRevisions).values({ hostingId, revision: 1, release })
    const input = {
      hostingId,
      generation: 1,
      ticket: randomUUID(),
      source: 'source',
      fenced: false,
    }
    await db.insert(schema.harnessCheckpoints).values({
      userId: owner,
      hostingId,
      identity: volumeIdentity(binding),
      revision: 1,
      ticket: input.ticket,
      daemon: 'source',
      volume: 'source-volume',
      manifest: { version: 1, bucket, entries: [] },
    })
    await advertise(db, 'target', 1, { [offerKey(binding)]: volumeIdentity(binding) })
    const target = {
      daemon: 'target',
      inspect: async () => null,
      preflight: async () => {},
      start: vi.fn(),
      check: vi.fn(),
      remove: vi.fn(),
    }
    const recover = (options: typeof input) =>
      recoverHosting(db, target, new Map([[release.releaseId, release]]), new Set([owner]), options)
    await expect(recover({ ...input, fenced: true })).rejects.toThrow('Drain')
    await db.update(hosts).set({ heartbeatAt: null }).where(eq(hosts.id, hostingId))
    await expect(recover(input)).rejects.toThrow('Drain')
    await expect(recover({ ...input, fenced: true, ticket: randomUUID() })).rejects.toThrow(
      'Checkpoint',
    )
    const results = await Promise.allSettled([
      recover({ ...input, fenced: true }),
      recover({ ...input, fenced: true }),
    ])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(await db.select().from(hosts).where(eq(hosts.id, hostingId))).toMatchObject([
      { daemon: 'target', generation: 2, phase: 'starting' },
    ])
    const [assignment] = await db
      .select()
      .from(schema.harnessLeases)
      .where(eq(schema.harnessLeases.hostingId, hostingId))
    expect(assignment?.daemon).toBe('target')
    await reconcileHosting(db, target, new Map([[release.releaseId, release]]), new Set([owner]))
    expect(target.start).toHaveBeenCalledWith(hostingId, 1, release, binding, assignment?.token)
    const worker: HarnessDocker = {
      ...target,
      inspect: async () => ({
        cid: 'test',
        running: true,
        revision: 1,
        image: imageId,
        lease: assignment!.token,
        binding: bindingDigest(selectBinding(JSON.stringify([binding]), hostingId, owner, release)),
      }),
    }
    const beat = {
      protocol: 1,
      accepting: true,
      active: 0,
      harnessId: release.harnessId,
      harnessVersion: release.harnessVersion,
      sdkVersion: release.sdkVersion,
    }
    const cycle = async (active: number, accepting = true) => {
      target.check.mockResolvedValue({ ...beat, active, accepting })
      await db
        .update(hosts)
        .set({ nextCheck: sql`now()-interval '2 hours'` })
        .where(eq(hosts.id, hostingId))
      expect(await reconcileHosting(db, worker, new Map([[release.releaseId, release]]))).toBe(true)
      const [row] = await db.select().from(hosts).where(eq(hosts.id, hostingId))
      return row
    }
    const expireIdle = () =>
      db
        .update(hosts)
        .set({ phase: 'ready', idleMinutes: 5, lastActiveAt: new Date(0) })
        .where(eq(hosts.id, hostingId))
    await expireIdle()
    expect(await cycle(1)).toMatchObject({ desired: 'running', sleeping: false })
    expect(await cycle(0)).toMatchObject({ desired: 'running', sleeping: false })
    await expireIdle()
    expect(await cycle(0)).toMatchObject({ desired: 'draining', sleeping: true, generation: 3 })
    expect(await cycle(1, false)).toMatchObject({ phase: 'draining' })
    expect(target.remove).not.toHaveBeenCalled()
    expect(await cycle(0, false)).toMatchObject({
      phase: 'stopped',
      desired: 'stopped',
      daemon: null,
      sleeping: true,
    })
    expect(target.remove).toHaveBeenCalledWith('test')
    expect(
      await db
        .select()
        .from(schema.harnessLeases)
        .where(eq(schema.harnessLeases.hostingId, hostingId)),
    ).toHaveLength(0)
    await db.delete(schema.harnessLeases).where(eq(schema.harnessLeases.hostingId, hostingId))
  } finally {
    if (prev === undefined) delete process.env.SHADOW_NINOID_BINDINGS_FILE
    else process.env.SHADOW_NINOID_BINDINGS_FILE = prev
    await rm(dir, { recursive: true, force: true })
    await db.delete(hosts).where(eq(hosts.id, hostingId))
  }
})

it('balances only eligible nodes and serializes competing failovers without reviving a drain', async () => {
  const release = {
    releaseId: 'fleet',
    imageId,
    harnessId: 'ninoid-deepseek',
    harnessVersion: '0.3.0-rc.4',
    sdkVersion: '0.1.41',
  }
  const ids = [randomUUID(), randomUUID(), randomUUID()]
  const offers: Record<string, string> = {}
  for (const id of ids) {
    await db.insert(hosts).values({ id, userId: owner, name: 'fleet', desired: 'running' })
    await db.insert(schema.hostingRevisions).values({ hostingId: id, revision: 1, release })
    offers[[id, owner, release.releaseId, imageId].join(':')] = 'a'.repeat(64)
  }
  const place = (daemon: string) => placeWorker(db, { daemon })
  const leases = schema.harnessLeases
  const nodes = schema.harnessNodes
  const rows = async () =>
    db
      .select()
      .from(leases)
      .where(eq(leases.identity, 'a'.repeat(64)))
  await advertise(db, 'fleet-a', 1, offers)
  await advertise(db, 'fleet-b', 1, offers)
  await advertise(db, 'fleet-c', 4, {})
  await advertise(db, 'fleet-0', 4, offers)
  await db
    .update(nodes)
    .set({ expiresAt: sql`now()-interval '1 second'` })
    .where(eq(nodes.daemon, 'fleet-0'))
  expect(await place('fleet-c')).toBe(false)
  expect(await place('fleet-0')).toBe(false)
  expect((await Promise.all([place('fleet-a'), place('fleet-a')])).filter(Boolean)).toHaveLength(1)
  expect(await place('fleet-b')).toBe(true)
  expect(await place('fleet-b')).toBe(false)
  const [previous] = await rows()
  if (!previous) throw Error('Missing assignment')
  const expire = () =>
    db
      .update(leases)
      .set({ expiresAt: sql`now()-interval '1 second'` })
      .where(eq(leases.hostingId, previous.hostingId))
  await db
    .update(hosts)
    .set({ nextCheck: sql`now()-interval '1 hour'` })
    .where(eq(hosts.id, previous.hostingId))
  await expire()
  const incompatible = Object.fromEntries(Object.keys(offers).map((k) => [k, 'f'.repeat(64)]))
  await advertise(db, 'fleet-c', 1, incompatible)
  await place('fleet-c')
  expect((await rows()).find((l) => l.hostingId === previous.hostingId)?.token).toBe(previous.token)
  await advertise(db, 'fleet-d', 1, offers)
  await Promise.all([place(previous.daemon), place('fleet-d'), place('fleet-d')])
  const moved = (await rows()).find((l) => l.hostingId === previous.hostingId)
  expect(moved?.daemon).toBe('fleet-d')
  expect(moved?.token).not.toBe(previous.token)
  expect(await renewLease(db, previous.daemon, previous.hostingId, previous.token)).toBe(false)
  await db.update(hosts).set({ desired: 'draining' }).where(eq(hosts.id, previous.hostingId))
  await expire()
  await place('fleet-d')
  expect((await rows()).some((l) => l.hostingId === previous.hostingId)).toBe(false)
  expect(await view(previous.hostingId)).toMatchObject({ desired: 'stopped', ready: false })
  for (const id of ids) {
    await db.delete(leases).where(eq(leases.hostingId, id))
    await db.delete(hosts).where(eq(hosts.id, id))
  }
})

it('manages a workspace, sandbox and leased hosting as one owner-scoped computer', async () => {
  const { createComputerControlHandler } = await import(
    '../src/modules/compute/routes/computer-control.handler'
  )
  const { computerSeeds } = await import('../src/modules/compute/services/computer-control.service')
  const userId = computerOwner
  const release = {
    ...catalog.get('probe')!,
    harnessId: 'ninoid-deepseek',
    harnessVersion: '0.3.0-rc.4',
    sdkVersion: '0.1.41',
  }
  const control = withDevices(
    db,
    createComputerControlHandler(
      db,
      [userId, other].join(','),
      [userId, other].join(','),
      new Map([['probe', release]]),
    ),
  )
  const call = (path = '/', data?: unknown, actor = userId, key = 'one') =>
    control.request(path, {
      method: !data ? 'GET' : path.endsWith('/hosting') ? 'PUT' : 'POST',
      headers: {
        Authorization: 'Bearer ' + deviceToken(actor),
        'Content-Type': 'application/json',
        'Idempotency-Key': key,
      },
      body: data ? JSON.stringify(data) : undefined,
    })
  const personal = await call('/', undefined, owner)
  expect(personal.status).toBe(200)
  expect(await personal.json()).toMatchObject({
    canHost: false,
    canRunCode: false,
    canLaunch: false,
    releases: [],
  })
  expect((await call('/', { name: 'denied', launch: true }, owner)).status).toBe(403)
  const pair = await Promise.all([call('/', { name: 'control' }), call('/', { name: 'control' })])
  expect(pair.map((r) => r.status).sort()).toEqual([200, 201])
  const { id, workspaceId } = (await pair[0]!.json()) as { id: string; workspaceId: string }
  expect(await pair[1]!.json()).toEqual({ id, workspaceId })
  expect((await call('/', { name: 'other' })).status).toBe(409)
  expect((await call('/', { workspaceId }, other)).status).toBe(404)
  expect((await call('/', { workspaceId }, userId, 'two')).status).toBe(409)
  const url = '/' + id + '/hosting'
  const payload = { releaseId: 'probe', revision: 1 }
  expect((await call(url, payload, other)).status).toBe(404)
  expect((await call(url, { ...payload, revision: 2 })).status).toBe(409)
  const put = await call(url, payload)
  expect(put.status).toBe(201)
  const { hostingId } = (await put.json()) as { hostingId: string }
  expect(await (await call(url, payload)).json()).toEqual({ hostingId })
  const matches = await computerSeeds(db, [hostingId])
  expect(matches({ userId, workspaceId, hostingId, revision: 1 })).toBe(true)
  expect(matches({ userId, workspaceId, hostingId, revision: 2 })).toBe(false)
  expect(matches({ userId, workspaceId: randomUUID(), hostingId, revision: 1 })).toBe(false)
  await db.insert(schema.sandboxJobs).values({
    userId,
    workspace: { workspaceId, revision: 1, writeBack: false },
    requestKey: 'test',
    digest: 'test',
    task: 'node',
    input: 'private-input',
    timeoutSeconds: 10,
  })
  await db.insert(schema.sandboxSnapshots).values({
    userId,
    workspaceId,
    revision: 2,
    name: 'control',
    ...(await encodeSnapshot(userId, [])),
  })
  if (rust) {
    await db
      .update(schema.sandboxJobs)
      .set({ status: 'cancelled' })
      .where(eq(schema.sandboxJobs.userId, userId))
    await collectWorkspaceStorage(db, Date.now() + 365 * 86400000)
    expect(
      await db
        .select()
        .from(schema.sandboxSnapshots)
        .where(eq(schema.sandboxSnapshots.userId, userId)),
    ).toHaveLength(2)
  }
  const daemon = 'private-node'
  await advertise(db, daemon, 1, {
    [offerKey({ hostingId, userId, ...release })]: 'private-identity',
  })
  const api = withDevices(
    db,
    createHostingHandler(
      db,
      userId,
      new Map([
        ['probe', release],
        ['second', catalog.get('second')!],
      ]),
    ),
  )
  const post = (path: string, data: object) =>
    api.request('/' + hostingId + '/' + path, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + deviceToken(userId),
        'Content-Type': 'application/json',
        'Idempotency-Key': randomUUID(),
      },
      body: JSON.stringify(data),
    })
  expect((await post('revisions', { generation: 1, releaseId: 'second' })).status).toBe(409)
  expect((await post('actions', { generation: 1, action: 'start' })).status).toBe(202)
  expect(await placeWorker(db, { daemon })).toBe(true)
  const [lease] = await db
    .select()
    .from(schema.harnessLeases)
    .where(eq(schema.harnessLeases.hostingId, hostingId))
  const token = lease!.token
  await db
    .update(hosts)
    .set({ phase: 'ready', observedRevision: 1, observedGeneration: 2, heartbeatAt: new Date() })
    .where(eq(hosts.id, hostingId))
  const result = await call()
  expect(result.status).toBe(200)
  const view = await result.json()
  expect(view).toMatchObject({
    computers: [
      {
        id,
        workspace: { workspaceId, revision: 2 },
        jobs: [{ task: 'node' }],
        hosting: {
          id: hostingId,
          ready: true,
          placement: 'assigned',
          eligible: 1,
          available: 0,
          seedRevision: 1,
        },
      },
    ],
  })
  expect(JSON.stringify(view)).not.toMatch(/private-|sha256:/)
  expect(JSON.stringify(view)).not.toContain(token)
  await db
    .update(schema.harnessLeases)
    .set({ expiresAt: new Date(0) })
    .where(eq(schema.harnessLeases.hostingId, hostingId))
  expect(await (await call()).json()).toMatchObject({
    computers: [{ hosting: { ready: false, placement: 'recovering', available: 1 } }],
  })
  const second = 'private-second'
  await advertise(db, second, 1, {
    [offerKey({ hostingId, userId, ...release })]: 'private-identity',
  })
  expect(await placeWorker(db, { daemon: second })).toBe(true)
  expect(await renewLease(db, daemon, hostingId, token)).toBe(false)
  expect(await (await call()).json()).toMatchObject({
    computers: [{ hosting: { ready: false, placement: 'assigned', eligible: 2, available: 1 } }],
  })
  const action = (action: string, generation: number, spec?: object) =>
    call('/' + id + '/actions', { action, generation, spec })
  expect((await action('destroy', 2)).status).toBe(409)
  expect((await action('sleep', 1)).status).toBe(409)
  expect((await action('sleep', 2)).status).toBe(202)
  await db
    .update(schema.harnessLeases)
    .set({ expiresAt: new Date(0) })
    .where(eq(schema.harnessLeases.hostingId, hostingId))
  await placeWorker(db, { daemon: second })
  expect(await (await call()).json()).toMatchObject({
    computers: [{ hosting: { sleeping: true, desired: 'stopped', generation: 3 } }],
  })
  expect((await action('start', 3)).status).toBe(409)
  const spec = { cpu: 3, memoryMiB: 3072, diskMiB: 1024, idleMinutes: 5 }
  expect((await action('resize', 3, { ...spec, cpu: 0 })).status).toBe(400)
  expect((await action('resize', 3, spec)).status).toBe(200)
  expect((await action('wake', 4)).status).toBe(202)
  expect((await action('resize', 5, spec)).status).toBe(409)
  const offers = { [offerKey({ hostingId, userId, ...release })]: 'private-identity' }
  for (const insufficient of [{ cpu: 2 }, { memoryMiB: 2048 }, { diskMiB: 512 }]) {
    await advertise(db, second, 4, offers, { ...spec, ...insufficient })
    expect(await placeWorker(db, { daemon: second })).toBe(false)
  }
  expect(await (await call()).json()).toMatchObject({
    computers: [{ hosting: { sleeping: false, spec, available: 0 } }],
  })
  await db.insert(schema.harnessCheckpoints).values({
    userId,
    hostingId,
    identity: 'private-identity',
    revision: 1,
    ticket: randomUUID(),
    daemon,
    volume: 'old',
    manifest: { version: 1, bucket, entries: [] },
  })
  await advertise(
    db,
    second,
    4,
    { [offerKey({ hostingId, userId, ...release })]: 'wrong-scope' },
    spec,
  )
  expect(await placeWorker(db, { daemon: second })).toBe(false)
  await advertise(db, second, 4, offers, spec)
  expect(await placeWorker(db, { daemon: second })).toBe(true)
  expect(await (await call()).json()).toMatchObject({ computers: [{ hosting: { available: 0 } }] })
  const limited = withDevices(db, createComputerControlHandler(db, userId, ''))
  const hidden = await limited.request('/', {
    headers: { Authorization: 'Bearer ' + deviceToken(userId) },
  })
  expect(await hidden.json()).toMatchObject({
    canHost: false,
    releases: [],
    computers: [{ hosting: null }],
  })
  expect((await action('stop', 5)).status).toBe(202)
  await db
    .update(schema.harnessLeases)
    .set({ expiresAt: new Date(0) })
    .where(eq(schema.harnessLeases.hostingId, hostingId))
  await placeWorker(db, { daemon: second })
  await db
    .update(schema.sandboxJobs)
    .set({ status: 'running' })
    .where(eq(schema.sandboxJobs.userId, userId))
  expect((await action('destroy', 6)).status).toBe(409)
  await db
    .update(schema.sandboxJobs)
    .set({ status: 'cancelled' })
    .where(eq(schema.sandboxJobs.userId, userId))
  expect((await action('destroy', 6)).status).toBe(200)
  expect(
    await db
      .select()
      .from(schema.harnessCheckpoints)
      .where(eq(schema.harnessCheckpoints.hostingId, hostingId)),
  ).toHaveLength(0)
  expect((await action('start', 6)).status).toBe(410)
  expect((await call('/', { name: 'control' })).status).toBe(410)
  expect(await (await call()).json()).toMatchObject({ computers: [] })
  expect((await call('/', { workspaceId }, userId, 'reimport')).status).toBe(201)
  const existing = randomUUID()
  await db.insert(schema.sandboxSnapshots).values({
    userId,
    workspaceId: existing,
    revision: 1,
    name: 'existing',
    ...(await encodeSnapshot(userId, [])),
  })
  expect((await call('/', { workspaceId: existing }, userId, 'import')).status).toBe(201)
  expect(await (await call('/', undefined, other)).json()).toMatchObject({ computers: [] })
})
