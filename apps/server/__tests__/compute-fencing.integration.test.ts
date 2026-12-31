import { installComputeOwners } from './fixtures/compute-owners'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as schema from '../src/db/schema'
import { docker } from '../src/lib/harness-docker'
import { type Binding, deployment, volumeIdentity } from '../src/lib/workload-binding'
import { workspaceClient } from '../src/lib/workspace-objects'
import {
  consumeAccess,
  issueAccess,
  validAccess,
} from '../src/modules/compute/services/computer-access.service'
import { publishCheckpoint } from '../src/modules/agents/services/harness-checkpoint.service'
import { renewLease } from '../src/modules/agents/services/harness-scheduler.service'
import { syncRoom } from '../src/modules/storage/services/room-workspace.service'
import {
  advertiseAccess,
  computerReady,
  finishComputer,
  pulseComputer,
  reserveComputer,
  saveBlocked,
  withdrawAccess,
} from '../src/modules/compute/services/workstation.service'
import { installWorkspaceAccounting } from './fixtures/workspace-accounting'

const capacity = { cpu: 2, memoryMiB: 4096, diskMiB: 1024 }
async function setup() {
  const ns = 'fence_' + randomUUID().replaceAll('-', '')
  const client = postgres(process.env.DATABASE_URL!, {
    connection: { search_path: ns },
    onnotice: () => {},
  })
  const db = drizzle(client, { schema })
  const id = randomUUID(),
    userId = randomUUID(),
    workspaceId = randomUUID()
  onTestFinished(async () => {
    await client.unsafe('drop schema if exists ' + ns + ' cascade')
    await client.end()
    vi.unstubAllEnvs()
  })
  await client.unsafe('create schema ' + ns)
  await installComputeOwners(client, userId)
  for (const table of [
    'cloud_compute_allocations',
    'cloud_hostings',
    'cloud_hosting_revisions',
    'cloud_harness_nodes',
    'cloud_studio_hostings',
    'cloud_harness_leases',
    'cloud_access_nodes',
    'cloud_access_tickets',
    'cloud_workstations',
    'cloud_computer_drives',
    'cloud_computers',
    'cloud_sandbox_jobs',
    'cloud_harness_checkpoints',
    'sandbox_snapshots',
  ]) {
    await client.unsafe(
      'create table ' + ns + '.' + table + ' (like public.' + table + ' including all)',
    )
  }
  await installWorkspaceAccounting(client)
  await db.insert(schema.cloudComputers).values({
    id,
    publicId: id,
    workspaceId,
    userId,
    requestKey: id,
    requestDigest: id,
  })
  await db.insert(schema.workstations).values({
    computerId: id,
    cpu: 1,
    memoryMiB: 1536,
    diskMiB: 512,
    idleMinutes: 0,
    phase: 'starting',
    desired: 'running',
  })
  await advertiseAccess(db, 'original', 1, new Set([userId]), capacity)
  const grant = await reserveComputer(db, 'original')
  if (!grant || !(await computerReady(db, grant))) throw Error('No workstation')
  return { db, client, grant, ns }
}

it('never revives an expired workstation or worker after waiting on an unchanged locked row', async () => {
  const { db, client, grant } = await setup()
  const hostingId = randomUUID(),
    token = randomUUID()
  await db.insert(schema.hostings).values({
    id: hostingId,
    userId: grant.userId,
    name: 'worker',
    daemon: 'original',
    desired: 'running',
  })
  await db.insert(schema.harnessLeases).values({
    hostingId,
    token,
    identity: 'worker',
    daemon: 'original',
    expiresAt: new Date(Date.now() + 60000),
  })
  await client`update cloud_workstations set expires_at=clock_timestamp()+interval '1 second'`
  await client`update cloud_harness_leases set expires_at=(select expires_at from cloud_workstations)`
  let pulse!: ReturnType<typeof pulseComputer>
  let renew!: ReturnType<typeof renewLease>
  await client.begin(async (tx) => {
    // SELECT FOR UPDATE (without changing a row) does not force the UPDATE
    // predicate to be evaluated again when the lock is released.
    await tx`select 1 from cloud_workstations for update`
    await tx`select 1 from cloud_harness_leases for update`
    const [owner] = await tx`select pg_backend_pid() as pid`
    pulse = pulseComputer(db, grant, true)
    renew = renewLease(db, 'original', hostingId, token)
    await vi.waitFor(
      async () => {
        const [blocked] = await client`select count(*)::int as n from pg_stat_activity
        where ${owner!.pid} = any(pg_blocking_pids(pid))`
        expect(blocked?.n).toBe(2)
      },
      { timeout: 950, interval: 20 },
    )
    await tx`select pg_sleep(greatest(0,extract(epoch from expires_at-clock_timestamp()))+0.05)
      from cloud_workstations`
  })
  expect(await Promise.all([pulse, renew])).toEqual(['lost', false])
})

it('admits exactly one replacement and rejects stale control, access and disk identity', async () => {
  const { db, client, grant } = await setup()
  const ticket = await issueAccess(
    db,
    grant.userId,
    grant.id,
    { mode: 'files' },
    new Map([['original', 'ws://localhost/access']]),
  )
  expect(ticket).toBeDefined()
  await advertiseAccess(db, 'replacement', 1, new Set([grant.userId]), capacity)
  await client`update cloud_workstations set expires_at=clock_timestamp()`
  const assignments = (
    await Promise.all(
      ['original', 'replacement', 'replacement'].map((host) => reserveComputer(db, host)),
    )
  ).filter(Boolean)
  expect(assignments).toHaveLength(1)
  const next = assignments[0]!
  expect(next.lease).not.toBe(grant.lease)
  expect(next.workspaceId).toBe(grant.workspaceId)
  expect(await computerReady(db, next)).toBe(true)
  expect(await consumeAccess(db, 'original', ticket!.protocol)).toBeUndefined()
  expect(await validAccess(db, 'original', grant, true)).toBe(false)
  expect(await validAccess(db, 'replacement', { ...next, workspaceId: randomUUID() }, true)).toBe(
    false,
  )
  expect(await pulseComputer(db, { ...next, workspaceId: randomUUID() }, true)).toBe('lost')
  expect(await pulseComputer(db, grant, true)).toBe('lost')
  expect(await saveBlocked(db, grant)).toBeUndefined()
  expect(await computerReady(db, grant)).toBe(false)
  await finishComputer(db, grant, true)
  expect(await validAccess(db, 'replacement', next, true)).toBe(true)
})

it('never queues a ticket behind another consumer and admits exactly one socket', async () => {
  const { db, client, grant } = await setup()
  const ticket = await issueAccess(
    db,
    grant.userId,
    grant.id,
    { mode: 'files' },
    new Map([['original', 'ws://localhost/access']]),
  )
  if (!ticket) throw Error('No ticket')
  const consume = () => consumeAccess(db, 'original', ticket.protocol)
  await client.begin(async (tx) => {
    await tx`select 1 from cloud_access_tickets for update`
    expect(await Promise.race([consume(), delay(1200, 'queued', { ref: false })])).toBeUndefined()
  })
  const claims = await Promise.all([consume(), consume(), consume()])
  expect(claims.filter(Boolean)).toHaveLength(1)
})

it('never withdraws a newer advertisement from a replacement on the same daemon', async () => {
  const { db, client, grant } = await setup()
  const users = new Set([grant.userId])
  const first = await advertiseAccess(db, 'original', 1, users, capacity)
  const latest = await advertiseAccess(db, 'original', 1, users, capacity)
  if (!first || !latest) throw Error('Missing advertisement')
  await withdrawAccess(db, 'original', first)
  expect(
    await client`select 1 from cloud_access_nodes where expires_at>clock_timestamp()`,
  ).toHaveLength(1)
  await withdrawAccess(db, 'original', latest)
  expect(
    await client`select 1 from cloud_access_nodes where expires_at>clock_timestamp()`,
  ).toHaveLength(0)
})

it.skipIf(!process.env.SHADOW_TEST_ACCESS).each(['SIGINT', 'SIGTERM'] as const)(
  'withdraws capacity and exits cleanly on %s in the actual gateway process',
  async (signal) => {
    const { client, ns } = await setup()
    const url = new URL(process.env.DATABASE_URL!)
    url.searchParams.set('search_path', ns)
    const probe = postgres(url.href)
    try {
      const [scope] =
        await probe`select current_schema() as name, current_schemas(false)=array[current_schema()] as isolated`
      expect(scope).toMatchObject({ name: ns, isolated: true })
    } finally {
      await probe.end()
    }
    const listener = createServer().listen(0, '127.0.0.1')
    await once(listener, 'listening')
    const address = listener.address()
    await new Promise<void>((resolve) => listener.close(() => resolve()))
    if (!address || typeof address === 'string') throw Error('No local port')
    const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/computer-access.ts'], {
      cwd: new URL('../', import.meta.url),
      stdio: 'ignore',
      env: {
        ...process.env,
        DATABASE_URL: url.href,
        SHADOW_ACCESS_IMAGE: process.env.SHADOW_TEST_ACCESS,
        SHADOW_ACCESS_PORT: String(address.port),
        SHADOW_ACCESS_USERS: randomUUID(),
        SHADOW_WORKSPACE_BUCKET: 'shadow-fence-' + randomUUID(),
      },
    })
    const exited = once(child, 'exit')
    const active = () =>
      client`select 1 from cloud_access_nodes where daemon<>'original' and expires_at>clock_timestamp()`
    try {
      await vi.waitFor(
        async () => {
          expect(child.exitCode).toBeNull()
          expect(await active()).toHaveLength(1)
        },
        { timeout: 10000, interval: 100 },
      )
      child.kill(signal)
      expect(await Promise.race([exited, delay(8000, 'timeout', { ref: false })])).toEqual([
        0,
        null,
      ])
      expect(await active()).toHaveLength(0)
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
      await exited
    }
  },
  25000,
)

it('rejects an expired activation marker and all replay attempts for the old checkpoint', async () => {
  const { db, client, grant } = await setup()
  const binding: Binding = {
    userId: grant.userId,
    workspaceId: grant.workspaceId,
    hostingId: randomUUID(),
    revision: 1,
    url: 'https://example.invalid',
    network: 'shadow-ninoid-test',
    project: 'fenced',
    agentId: 'test',
    visibilityScope: 'private',
    model: 'test',
    releaseId: 'test',
    imageId: 'sha256:' + 'a'.repeat(64),
    agentToken: 'fixture',
    apiKey: 'fixture',
  }
  const token = randomUUID(),
    bucket = 'shadow-fence-' + randomUUID(),
    ticket = randomUUID()
  vi.stubEnv('SHADOW_WORKSPACE_BUCKET', bucket)
  const location = {
    userId: grant.userId,
    hostingId: binding.hostingId,
    identity: volumeIdentity(binding),
    daemon: 'original',
    volume: 'temporary',
  }
  await db.insert(schema.hostings).values({
    id: binding.hostingId,
    userId: grant.userId,
    name: 'worker',
    daemon: 'original',
    desired: 'running',
  })
  await db.insert(schema.harnessLeases).values({
    hostingId: binding.hostingId,
    token,
    identity: location.identity,
    daemon: 'original',
    expiresAt: new Date(Date.now() + 60000),
  })
  await db.insert(schema.harnessCheckpoints).values({
    ...location,
    revision: 1,
    ticket,
    manifest: { bucket, version: 1, entries: [] },
  })
  const replay = (lease?: string) =>
    publishCheckpoint(db, location, { ticket, base: 0 }, 'unused', lease)
  expect(await replay(token)).toBe(1)
  await expect(replay()).rejects.toThrow('Worker lease lost')
  await expect(replay(randomUUID())).rejects.toThrow('Worker lease lost')
  const stream = deployment(db, binding, true, token)
  expect((await stream.next()).done).toBe(false)
  await client`update cloud_harness_leases set expires_at=clock_timestamp()`
  await expect(stream.next()).rejects.toThrow('Lost lease')
  await expect(replay(token)).rejects.toThrow('Worker lease lost')
})

it.skipIf(!process.env.SHADOW_TEST_ACCESS || process.env.SHADOW_TEST_RUSTFS !== '1')(
  'rolls back a snapshot and its quota if the writer expires during a save, then restores a separate disk',
  async () => {
    const { db, client, grant } = await setup()
    const rust = workspaceClient(),
      bucket = 'shadow-fence-' + randomUUID()
    await rust.makeBucket(bucket)
    vi.stubEnv('SHADOW_WORKSPACE_BUCKET', bucket)
    const containers: string[] = []
    async function disk() {
      const name = 'shadow-fence-' + randomUUID()
      containers.push(name)
      const cid = await docker(
        'run',
        '-d',
        '--rm',
        '--name',
        name,
        '--pull=never',
        '--network=none',
        '--read-only',
        '--user',
        '1000:1000',
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        '--tmpfs',
        '/work:rw,nosuid,nodev,size=32m,uid=1000,gid=1000,mode=0700',
        '--entrypoint',
        'sleep',
        process.env.SHADOW_TEST_ACCESS!,
        '60',
      )
      return cid
    }
    try {
      await db.insert(schema.sandboxSnapshots).values({
        userId: grant.userId,
        workspaceId: grant.workspaceId,
        name: 'fenced',
        revision: 1,
        manifest: { bucket, version: 1, entries: [] },
        files: null,
      })
      const old = await disk()
      await docker('exec', old, 'sh', '-c', 'echo stale > /work/lost.txt')
      await client.unsafe(`create function expire_writer() returns trigger language plpgsql as $$
        begin update cloud_workstations set expires_at=clock_timestamp(); return new; end $$
      `)
      await client.unsafe(
        'create trigger slow_save after insert on sandbox_snapshots for each row execute function expire_writer()',
      )
      await expect(syncRoom(db, grant, old, [])).rejects.toThrow('Lease changed')
      expect(await client`select revision from sandbox_snapshots`).toEqual([{ revision: 1 }])
      expect(await client`select versions::int,bytes::int from workspace_usage`).toEqual([
        { versions: 1, bytes: 0 },
      ])
      await client.unsafe('drop trigger slow_save on sandbox_snapshots')
      await advertiseAccess(db, 'replacement', 1, new Set([grant.userId]), capacity)
      await client`update cloud_workstations set expires_at=clock_timestamp()`
      const next = await reserveComputer(db, 'replacement')
      if (!next || !(await computerReady(db, next))) throw Error('Missing replacement')
      const current = await disk()
      expect(await docker('exec', current, 'ls', '-A', '/work')).toBe('')
      await docker('exec', current, 'sh', '-c', 'echo active > /work/accepted.txt')
      await expect(syncRoom(db, next, current, [])).resolves.toMatchObject({ revision: 2 })
      await expect(syncRoom(db, grant, old, [])).rejects.toThrow('Lease changed')
      expect(
        await client`select manifest->'entries'->0->>'name' as file
        from sandbox_snapshots where revision>1`,
      ).toEqual([{ file: 'accepted.txt' }])
    } finally {
      for (const cid of containers) await docker('rm', '-f', cid).catch(() => {})
      for await (const item of rust.listObjectsV2(bucket, '', true))
        if (item.name) await rust.removeObject(bucket, item.name)
      await rust.removeBucket(bucket)
    }
  },
  30000,
)

it('rechecks interactive authority across pause and restore without interrupting the machine lease', async () => {
  const { db, client, grant } = await setup()
  const issue = () =>
    issueAccess(
      db,
      grant.userId,
      grant.id,
      { mode: 'files' },
      new Map([['original', 'ws://localhost/access']]),
    )
  const before = await consumeAccess(db, 'original', (await issue())!.protocol)
  const unused = await issue()
  expect(await validAccess(db, 'original', before!, true)).toBe(true)
  await client`update users set suspended_at=clock_timestamp(),delegations_revoked_at=clock_timestamp()`
  expect(await validAccess(db, 'original', before!)).toBe(false)
  expect(await issue()).toBeUndefined()
  expect(await consumeAccess(db, 'original', unused!.protocol)).toBeUndefined()
  expect(await pulseComputer(db, grant, false)).not.toBe('lost')
  await client`update users set suspended_at=null,delegations_revoked_at=clock_timestamp()`
  for (const active of [true, false])
    expect(await validAccess(db, 'original', before!, active)).toBe(false)
  const restored = await consumeAccess(db, 'original', (await issue())!.protocol)
  expect(await validAccess(db, 'original', restored!, true)).toBe(true)
  expect(restored!.lease).toBe(before!.lease)
})
