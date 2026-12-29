import { installComputeOwners } from './fixtures/compute-owners'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as schema from '../src/db/schema'
import { placementLock, reserveContainer } from '../src/modules/compute/services/compute-capacity'
import {
  computerStatus,
  formatComputerStatus,
} from '../src/modules/compute/services/computer-status'
import {
  advertiseAccess,
  applyCommand,
  computerReady,
  finishComputer,
  reserveComputer,
  saveBlocked,
} from '../src/modules/compute/services/workstation.service'

const database = process.env.DATABASE_URL
const spec = { cpu: 1, memoryMiB: 1536, diskMiB: 512, idleMinutes: 0 }
const daemon = 'internal-daemon-' + randomUUID()
const capacity = { cpu: 5, memoryMiB: 8192, diskMiB: 4096 }
const userId = randomUUID()
const environment = {
  SHADOW_ACCESS_ROUTES: JSON.stringify({ [daemon]: 'wss://private.example.test/access' }),
  SHADOW_ACCESS_USERS: userId,
  SHADOW_SANDBOX_USERS: userId,
  SHADOW_SANDBOX_CODE_USERS: userId,
  SHADOW_WORKSPACE_BUCKET: 'private-bucket',
}

async function run(url: string, args: string[], extra: Record<string, string> = {}) {
  const proc = spawn(process.execPath, ['--import', 'tsx', 'scripts/computer-status.ts', ...args], {
    cwd: new URL('..', import.meta.url),
    env: { PATH: process.env.PATH, DATABASE_URL: url, ...environment, ...extra },
    timeout: 25000,
  })
  let stdout = '',
    stderr = ''
  proc.stdout.on('data', (chunk) => {
    stdout += chunk
  })
  proc.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  const [code] = await once(proc, 'close')
  return { code, stdout, stderr }
}

async function fixture() {
  const scope = 'status_' + randomUUID().replaceAll('-', '')
  const url = new URL(database!)
  url.searchParams.set('search_path', scope)
  const client = postgres(url.href, { onnotice: () => {} })
  const db = drizzle(client, { schema })
  const close = async () => {
    try {
      await client.unsafe('drop schema if exists ' + scope + ' cascade')
    } finally {
      await client.end()
    }
  }
  try {
    await client.unsafe('create schema ' + scope)
    await installComputeOwners(client, userId)
    for (const name of [
      'cloud_compute_allocations',
      'cloud_hostings',
      'cloud_harness_leases',
      'cloud_access_nodes',
      'cloud_workstations',
      'cloud_computer_drives',
      'cloud_computers',
    ]) {
      await client.unsafe(
        'create table ' + scope + '.' + name + ' (like public.' + name + ' including all)',
      )
    }
    const computer = async (owner = userId, cpu = 1) => {
      const id = randomUUID()
      await db.insert(schema.cloudComputers).values({
        id,
        userId: owner,
        workspaceId: randomUUID(),
        publicId: id,
        requestKey: id,
        requestDigest: 'private-api-key',
      })
      await db.insert(schema.workstations).values({
        computerId: id,
        ...spec,
        cpu,
        phase: 'starting',
        desired: 'running',
      })
      return id
    }
    return { db, client, url: url.href, computer, close }
  } catch (error) {
    await close()
    throw error
  }
}

describe.skipIf(!database)('read-only computer status on PostgreSQL', () => {
  let test: Awaited<ReturnType<typeof fixture>>
  beforeEach(async () => {
    for (const [key, value] of Object.entries(environment)) vi.stubEnv(key, value)
    test = await fixture()
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    await test?.close()
  })

  it('uses the actual four-way placement ledger and separates pending demand from stale leases', async () => {
    const { db, client, computer } = test
    await advertiseAccess(db, daemon, 2, new Set([userId]), capacity)
    const hostingId = randomUUID(),
      token = randomUUID()
    await db
      .insert(schema.hostings)
      .values({ id: hostingId, userId, name: 'secret-project.txt', ...spec })
    await db.insert(schema.harnessLeases).values({
      hostingId,
      token,
      daemon,
      identity: 'private-identity',
      expiresAt: new Date(Date.now() + 60000),
    })
    await db.transaction(async (tx) => {
      await tx.execute(placementLock)
      for (const kind of ['sandbox', 'application'] as const) {
        expect(
          await reserveContainer(
            tx,
            { daemon, ...capacity },
            {
              kind,
              token: randomUUID(),
              id: randomUUID(),
              generation: 1,
              seconds: 60,
            },
          ),
        ).toBe(true)
      }
    })
    const id = await computer()
    const grant = await reserveComputer(db, daemon)
    expect(grant?.id).toBe(id)
    expect(await computerReady(db, grant!)).toBe(true)
    const when = '2026-01-02T03:04:05.000Z'
    await client`update cloud_workstations set last_sync_at=${when} where computer_id=${id}`
    await computer()
    await computer(userId, 2)
    await computer(randomUUID())
    const report = await computerStatus(db)
    expect(report).toMatchObject({
      healthyNodes: 1,
      availableNodes: 1,
      issues: ['placement_blocked'],
      nodes: [
        {
          budget: { cpu: 5, slots: 2, memoryMiB: 8192, diskMiB: 4096 },
          reserved: { cpu: 4, slots: 1, memoryMiB: 4544, diskMiB: 1744 },
        },
      ],
      machines: { total: 4, queued: 3, ready: 1, recovering: 0 },
      queue: { busy: 1, dispatchable: 1, blocked: 1 },
      sync: { readyNeverSynced: 0 },
    })
    expect(new Date(report.sync.lastSyncAt!).toISOString()).toBe(when)
    expect(report.sync.oldestReadySyncAt).toBe(report.sync.lastSyncAt)
    const output = JSON.stringify(report) + formatComputerStatus(report)
    for (const privateValue of [
      token,
      id,
      userId,
      daemon,
      hostingId,
      grant!.lease,
      'private.example.test',
      'private-api-key',
      'private-identity',
      'private-bucket',
      'secret-project.txt',
    ])
      expect(output).not.toContain(privateValue)
    await client`update cloud_compute_allocations set expires_at=now()`
    await client`update cloud_harness_leases set expires_at=now()`
    expect((await computerStatus(db)).nodes[0]?.reserved).toEqual({
      cpu: 1,
      slots: 1,
      memoryMiB: 1536,
      diskMiB: 512,
    })
  })

  it('tracks save failure, heartbeat loss, lease expiry and recovery while ignoring destroyed machines', async () => {
    const { db, client, computer } = test
    await advertiseAccess(db, daemon, 1, new Set([userId]), capacity)
    const id = await computer()
    const grant = await reserveComputer(db, daemon)
    expect(await computerReady(db, grant!)).toBe(true)
    const [running] = await db.select().from(schema.workstations)
    expect(
      await applyCommand(db, running!, { action: 'stop', generation: grant!.generation }),
    ).toBe(true)
    expect(await saveBlocked(db, grant!)).toBe(grant!.generation + 1)
    expect(await computerStatus(db)).toMatchObject({
      availableNodes: 0,
      healthyNodes: 1,
      issues: ['save_failed'],
      machines: { ready: 1, saveFailed: 1 },
      sync: { readyNeverSynced: 1 },
    })
    await client`update cloud_access_nodes set expires_at=now()`
    expect(await computerStatus(db)).toMatchObject({
      healthyNodes: 0,
      expiredNodes: 1,
      nodes: [],
      machines: { disconnected: 1, recovering: 0 },
    })
    await client`update cloud_workstations set expires_at=now() where computer_id=${id}`
    expect(await computerStatus(db)).toMatchObject({
      machines: { ready: 0, disconnected: 0, recovering: 1 },
      queue: { blocked: 1 },
    })
    await advertiseAccess(db, daemon, 1, new Set([userId]), capacity)
    const recovered = await reserveComputer(db, daemon)
    expect(recovered?.lease).not.toBe(grant?.lease)
    expect(await computerReady(db, recovered!)).toBe(true)
    expect(await computerStatus(db)).toMatchObject({
      ok: true,
      machines: { ready: 1, recovering: 0, saveFailed: 0 },
    })
    await client`update cloud_workstations set generation=generation+1 where computer_id=${id}`
    expect(await computerStatus(db)).toMatchObject({
      ok: false,
      issues: ['stale_ready'],
      machines: { ready: 0, staleReady: 1 },
    })
    await client`update cloud_computers set destroyed_at=now() where id=${id}`
    expect(await computerStatus(db)).toMatchObject({ machines: { total: 0 } })
  })

  it('distinguishes a revoked grant, a lost drain lease and a failed start in retry backoff', async () => {
    const { db, client, computer } = test
    await advertiseAccess(db, daemon, 2, new Set([userId]), capacity)
    const id = await computer()
    const first = await reserveComputer(db, daemon)
    expect(await computerReady(db, first!)).toBe(true)
    vi.stubEnv('SHADOW_ACCESS_USERS', '')
    expect((await computerStatus(db)).machines).toMatchObject({ ready: 1, inaccessible: 1 })
    vi.stubEnv('SHADOW_ACCESS_USERS', userId)
    const [running] = await db.select().from(schema.workstations)
    expect(
      await applyCommand(db, running!, { action: 'sleep', generation: first!.generation }),
    ).toBe(true)
    const failed = await computer()
    const next = await reserveComputer(db, daemon)
    expect(next?.id).toBe(failed)
    await finishComputer(db, next!, true)
    await client`update cloud_workstations set next_check=now()+interval '1 hour' where computer_id=${failed}`
    await client`update cloud_workstations set expires_at=now() where computer_id=${id}`
    expect(await reserveComputer(db, daemon)).toBeUndefined()
    expect(await computerStatus(db)).toMatchObject({
      issues: ['lease_lost', 'start_failed'],
      machines: { total: 2, sleeping: 1, leaseLost: 1, startFailed: 1, recovering: 0 },
      queue: { dispatchable: 0, busy: 0, blocked: 0, oldestWaitSeconds: null },
    })
  })

  it('checks gateway admission with the API grants and never confuses an unrouted or private worker with healthy capacity', async () => {
    const { db, client } = test
    await advertiseAccess(db, daemon, 1, new Set([randomUUID()]), capacity)
    await advertiseAccess(db, 'unrouted', 2, new Set([userId]), capacity)
    expect(await computerStatus(db)).toMatchObject({
      ok: false,
      healthyNodes: 0,
      availableNodes: 0,
    })
    await advertiseAccess(db, daemon, 1, new Set([userId]), capacity)
    expect(await computerStatus(db)).toMatchObject({
      ok: false,
      healthyNodes: 1,
      issues: ['missing_route'],
    })
    await client`update cloud_access_nodes set expires_at=now() where daemon='unrouted'`
    expect(await computerStatus(db)).toMatchObject({ ok: true, healthyNodes: 1, availableNodes: 1 })
    for (const key of Object.keys(environment)) {
      vi.stubEnv(key, key === 'SHADOW_ACCESS_ROUTES' ? '{}' : '')
      expect((await computerStatus(db)).healthyNodes).toBe(0)
      vi.stubEnv(key, environment[key as keyof typeof environment])
    }
  })

  it('runs the real CLI read-only, differentiates diagnostic and check exits, and hides configuration errors', async () => {
    const { db, client, url } = test
    const empty = await run(url, ['--json', '--check'])
    expect(empty.code).toBe(1)
    expect(JSON.parse(empty.stdout)).toMatchObject({ ok: false, issues: ['no_healthy_node'] })
    const plain = await run(url, [])
    expect(plain.code).toBe(0)
    expect(plain.stdout).toContain('no_healthy_node')
    await advertiseAccess(db, daemon, 1, new Set([userId]), capacity)
    // A cold TS process on a shared runner may take longer than a gateway
    // heartbeat. Expiry is tested independently without a subprocess.
    await client`update cloud_access_nodes set expires_at=now()+interval '2 minutes'`
    // This view exposes its row only to a read-only transaction.
    await client`alter table cloud_access_nodes rename to private_nodes`
    await client`create view cloud_access_nodes as select * from private_nodes
      where current_setting('transaction_read_only')='on'`
    const online = await run(url, ['--check', '--json'])
    expect(online.code).toBe(0)
    expect(JSON.parse(online.stdout)).toMatchObject({ ok: true, healthyNodes: 1 })
    expect(online.stdout).not.toContain(daemon)
    expect(online.stderr).toBe('')
    const bad = await run(url, ['--json'], {
      SHADOW_ACCESS_ROUTES: 'deliberately-invalid-private-secret',
    })
    expect(bad.code).toBe(2)
    expect(JSON.parse(bad.stdout)).toEqual({
      ok: false,
      issues: ['configuration_or_database_error'],
    })
    expect(bad.stderr).toBe('')
  }, 120000)
})
