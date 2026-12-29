import { installComputeOwners } from './fixtures/compute-owners'
import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { expect, it } from 'vitest'
import * as schema from '../src/db/schema'
import { appHost } from '../src/lib/application-contract'
import { appScheduler } from '../src/modules/applications/services/application-scheduler.service'
import { releaseContainer } from '../src/modules/compute/services/compute-capacity'
import { claimJob } from '../src/modules/compute/services/sandbox-job.service'
import {
  advertiseAccess,
  reserveComputer,
} from '../src/modules/compute/services/workstation.service'

it('admits four kinds of workload against one physical daemon and only rolls with spare capacity', async () => {
  const ns = 'capacity_' + randomUUID().replaceAll('-', '')
  const client = postgres(
    process.env.DATABASE_URL ?? 'postgresql://shadow:shadow@127.0.0.1:5432/shadow',
    { connection: { search_path: ns } },
  )
  const db = drizzle(client, { schema })
  const userId = randomUUID(),
    hostingId = randomUUID(),
    id = randomUUID(),
    jobId = randomUUID()
  const daemon = 'same-daemon',
    zone = 'host.test'
  const host = { daemon, cpu: 3, memoryMiB: 5000, diskMiB: 3000 }
  const node = appScheduler(db, 'alias', zone, new Set([userId]), 2)
  try {
    await client.unsafe('create schema ' + ns)
    await installComputeOwners(client, userId)
    for (const table of [
      'cloud_compute_allocations',
      'cloud_hostings',
      'cloud_harness_leases',
      'cloud_access_nodes',
      'cloud_workstations',
      'cloud_computer_drives',
      'cloud_computers',
      'cloud_sandbox_jobs',
    ])
      await client.unsafe(
        'create table ' + ns + '.' + table + ' (like public.' + table + ' including all)',
      )
    await db
      .insert(schema.hostings)
      .values({ id: hostingId, userId, name: 'held', cpu: 1, memoryMiB: 1536, diskMiB: 512 })
    await db.insert(schema.harnessLeases).values({
      hostingId,
      token: randomUUID(),
      daemon,
      identity: 'host',
      expiresAt: new Date(Date.now() + 60000),
    })
    await db.insert(schema.cloudComputers).values({
      id,
      publicId: id,
      workspaceId: randomUUID(),
      userId,
      requestKey: id,
      requestDigest: id,
      appGeneration: 1,
      app: { domain: appHost(id, zone), entry: 'server.js', revision: 1 },
    })
    await db.insert(schema.workstations).values({
      computerId: id,
      cpu: 1,
      memoryMiB: 1536,
      diskMiB: 512,
      idleMinutes: 1,
      phase: 'starting',
      desired: 'running',
    })
    await advertiseAccess(db, daemon, 4, new Set([userId]), host)
    await client`update users set suspended_at=now()`
    expect(await reserveComputer(db, daemon)).toBeUndefined()
    await client`update users set suspended_at=null`
    expect(await reserveComputer(db, daemon)).toMatchObject({ id })
    await db.insert(schema.sandboxJobs).values({
      id: jobId,
      userId,
      task: 'text-stats',
      input: 'source',
      timeoutSeconds: 30,
      requestKey: jobId,
      digest: jobId,
    })
    await client`update users set suspended_at=now()`
    expect(await node.claim(host)).toHaveLength(0)
    expect(await claimJob(db, 'docker:' + daemon, [], host)).toBeUndefined()
    await client`update users set suspended_at=null`
    expect(await node.claim({ ...host, memoryMiB: 4095 })).toHaveLength(0)
    expect(await node.claim({ ...host, diskMiB: 1471 })).toHaveLength(0)
    // Two separate processes racing for the last CPU. The loser must leave input intact.
    const [app, job] = await Promise.all([
      node.claim(host),
      claimJob(db, 'docker:' + daemon, [], host),
    ])
    expect(app.length + Number(Boolean(job))).toBe(1)
    if (job) {
      await releaseContainer(db, job.lease, job.id, 0)
      expect(await node.claim(host)).toHaveLength(1)
    } else {
      expect(await db.select().from(schema.sandboxJobs)).toMatchObject([
        { input: 'source', status: 'queued' },
      ])
    }
    await client`update users set suspended_at=now()`
    expect(await node.admit(host, id, 1)).toBe(false)
    await client`update users set suspended_at=null`
    expect(await node.admit(host, id, 1)).toBe(true)
    await client`update cloud_computers set app_generation=2,app_active=app||'{"generation":1}'::jsonb`
    expect(await node.admit(host, id, 2)).toBe(false)
    expect(await node.admit(host, id, 99)).toBe(false)
    await client`update cloud_harness_leases set expires_at=now()-interval '1 second'`
    expect(await node.admit(host, id, 2)).toBe(true)
    expect(await db.select().from(schema.computeAllocations)).toHaveLength(2)
    await client`update cloud_computers set app_until=now()-interval '1 second'`
    expect(await node.renew()).toHaveLength(0)
    expect(await node.admit(host, id, 1)).toBe(false)
  } finally {
    await client.unsafe('drop schema if exists ' + ns + ' cascade')
    await client.end()
  }
})
