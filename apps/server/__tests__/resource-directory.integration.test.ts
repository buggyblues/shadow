import { randomUUID } from 'node:crypto'
import { eq, inArray, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '../src/db'
import {
  cloudComputers,
  computerApps,
  hostings,
  sandboxJobs,
  sandboxSnapshots,
  users,
  workstations,
} from '../src/db/schema'
import { standard } from '../src/lib/computer-runtime'
import { listResources, type Resource } from '../src/modules/compute/resource-catalog'
import { businessFixture } from './fixtures/business'

describe.runIf(process.env.DATABASE_URL)('Scoped cloud inventory and lifecycle', () => {
  const initial = businessFixture()
  type Account = Awaited<ReturnType<typeof initial.account>>
  let owner: Account, other: Account, call: typeof initial.call
  const workspaceId = randomUUID(),
    id = randomUUID(),
    token = randomUUID(),
    hostingId = randomUUID(),
    appId = randomUUID(),
    jobId = randomUUID()
  const action = (action: string, generation: number) =>
    call(owner.cookie, '/api/cloud/computers/' + id + '/actions', 'POST', { action, generation })
  const directory = async (user: Account, query = '') => {
    const response = await user.request('/resources' + query)
    const page = await response.json()
    expect(response.status, JSON.stringify(page).slice(0, 110)).toBe(200)
    return page as { items: Resource[]; nextCursor: string | null }
  }
  beforeAll(async () => {
    ;[owner, other] = await Promise.all([initial.account(), initial.account()])
    for (const key of ['SHADOW_SANDBOX_USERS', 'SHADOW_HARNESS_USERS', 'SHADOW_SANDBOX_CODE_USERS'])
      vi.stubEnv(key, owner.id + ',' + other.id)
    call = businessFixture().call
    await db.insert(sandboxSnapshots).values(
      [1, 2].map((revision) => ({
        userId: owner.id,
        workspaceId,
        revision,
        name: 'Persistent work',
        files: [{ name: 'private.txt', content: 'private-file-body' }],
      })),
    )
    await db.insert(hostings).values({
      userId: owner.id,
      id: hostingId,
      name: 'Retained bot',
      desired: 'running',
      phase: 'starting',
      ...standard,
    })
    await db.insert(cloudComputers).values({
      userId: owner.id,
      id,
      workspaceId,
      hostingId,
      publicId: 'managed-' + id,
      requestKey: randomUUID(),
      requestDigest: 'a'.repeat(64),
      seedRevision: 1,
      agentEnabled: true,
    })
    await db.insert(workstations).values({
      computerId: id,
      phase: 'ready',
      desired: 'running',
      epoch: 1,
      daemon: 'secret-node-address',
      token,
      expiresAt: new Date(Date.now() + 60000),
      ...standard,
    })
    await db.insert(computerApps).values({
      id: appId,
      userId: owner.id,
      computerId: id,
      name: 'Persistent service',
      sourceName: 'source',
      phase: 'offline',
    })
    await db.insert(sandboxJobs).values({
      id: jobId,
      userId: owner.id,
      requestKey: randomUUID(),
      digest: 'f'.repeat(64),
      task: 'text-stats',
      workspace: { workspaceId, revision: 2, writeBack: false },
      input: 'private-workload',
      timeoutSeconds: 30,
      queueUntil: new Date(Date.now() + 60000),
    })
  })
  afterAll(async () => {
    vi.unstubAllEnvs()
    await db.delete(computerApps).where(eq(computerApps.id, appId))
    await db.delete(sandboxJobs).where(eq(sandboxJobs.id, jobId))
    await db.delete(cloudComputers).where(eq(cloudComputers.id, id))
    await db.delete(hostings).where(eq(hostings.id, hostingId))
    if (owner && other) await db.delete(users).where(inArray(users.id, [owner.id, other.id]))
  })
  it('lists all eight resources without private capabilities, secrets or historical file contents', async () => {
    const page = await listResources(db, owner.id, { limit: 100 })
    expect(new Set(page.items.map((r) => r.kind))).toEqual(
      new Set([
        'machine',
        'computer',
        'workspace',
        'runtime',
        'bot',
        'application',
        'job',
        'lease',
      ]),
    )
    expect(page.items.filter((r) => r.kind === 'workspace')).toMatchObject([
      { key: 'workspace:' + workspaceId, revision: 2 },
    ])
    for (const value of [
      token,
      'secret-node-address',
      'private-file-body',
      'private-workload',
      'private.txt',
    ])
      expect(JSON.stringify(page)).not.toContain(value)
    expect((await directory(other)).items).toEqual([])
    expect((await owner.request('/resources?userId=' + other.id)).status).toBe(400)
    expect((await owner.request('/resources?kind=credentials')).status).toBe(400)
    const keys: string[] = []
    let cursor: string | null = null
    do {
      const result = await directory(
        owner,
        '?limit=2' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
      )
      keys.push(...result.items.map((r) => r.key))
      cursor = result.nextCursor
    } while (cursor && keys.length < 50)
    expect(keys).toEqual(page.items.map((r) => r.key))
  })
  it('checks project membership and binding owner when paired devices are available', async () => {
    await db.transaction(async (tx) => {
      // The transaction-local views model the independent application projection.
      await tx.execute(
        sql`create temporary table application_paired_computers_v1(project_key text,actor_id text,computer_id text,label text,heartbeat_at numeric)`,
      )
      await tx.execute(
        sql`create temporary table studio_service_access_v1(project_key text,actor_id text,role text)`,
      )
      await tx.execute(
        sql`insert into application_paired_computers_v1 values('team',${owner.id},'cmp_00000000000000000000000000000001','My desktop',extract(epoch from now()))`,
      )
      await tx.execute(
        sql`insert into studio_service_access_v1 values('team',${owner.id},'editor'),('team',${other.id},'owner')`,
      )
      await tx.execute(
        sql`select set_config('search_path','pg_temp,'||current_setting('search_path'),true)`,
      )
      const query = { kind: 'computer' as const, limit: 30 }
      const own = await listResources(tx, owner.id, query)
      expect(own.items.some((item) => item.source === 'paired' && item.state === 'online')).toBe(
        true,
      )
      expect((await listResources(tx, other.id, query)).items).toEqual([])
      await tx.execute(sql`delete from studio_service_access_v1 where actor_id=${owner.id}`)
      expect(
        (await listResources(tx, owner.id, query)).items.some((item) => item.source === 'paired'),
      ).toBe(false)
      await tx.execute(
        sql`drop table pg_temp.application_paired_computers_v1,pg_temp.studio_service_access_v1`,
      )
    })
  })
  it('distinguishes an expired lease from a stopped computer and ignores stale commands', async () => {
    await db
      .update(workstations)
      .set({ expiresAt: new Date(Date.now() - 10000) })
      .where(eq(workstations.computerId, id))
    expect((await directory(owner, '?kind=lease')).items).toMatchObject([{ state: 'expired' }])
    expect((await directory(owner, '?kind=computer')).items).toMatchObject([
      { state: 'recovering' },
    ])
    expect((await action('stop', 2)).status).toBe(409)
    expect((await action('stop', 1)).status).toBe(202)
    expect((await action('stop', 1)).status).toBe(409)
    expect((await directory(owner, '?kind=computer')).items).toMatchObject([{ state: 'draining' }])
    expect((await action('destroy', 2)).status).toBe(409)
    const view = await directory(owner)
    for (const key of [
      'bot:hosting:' + hostingId,
      'application:service:' + appId,
      'job:sandbox:' + jobId,
      'workspace:' + workspaceId,
    ]) {
      expect(view.items.some((r) => r.key === key)).toBe(true)
    }
    expect(view.items.find((r) => r.kind === 'bot')?.state).toBe('starting')
    expect(view.items.find((r) => r.kind === 'job')?.state).toBe('queued')
  })
  it('takes withdrawn compute grants out of the directory without changing stored resources', async () => {
    vi.stubEnv('SHADOW_SANDBOX_USERS', '')
    vi.stubEnv('SHADOW_HARNESS_USERS', '')
    const { items } = await directory(owner)
    expect(items.map((entry) => entry.kind).sort()).toEqual(['computer', 'workspace'])
    expect(items.find((entry) => entry.kind === 'computer')?.machineKey).toBeUndefined()
    expect(await db.select().from(hostings).where(eq(hostings.id, hostingId))).toHaveLength(1)
  })

  it('lets any signed-in account manage its own stopped computer without allocating a runtime', async () => {
    vi.stubEnv('SHADOW_SANDBOX_USERS', '')
    vi.stubEnv('SHADOW_HARNESS_USERS', '')
    const { call: request } = businessFixture()
    const root = '/api/cloud/computers'
    const key = { 'Idempotency-Key': randomUUID() }
    const data = { name: 'Personal' }
    expect((await request('', root)).status).toBe(401)
    const empty = await request(other.cookie, root)
    expect(empty.status).toBe(200)
    expect(await empty.json()).toMatchObject({
      computers: [],
      canRunCode: false,
      canLaunch: false,
      canAccess: false,
      canHost: false,
    })
    expect((await request(other.cookie, root, 'POST', { ...data, launch: true }, key)).status).toBe(
      403,
    )
    expect((await request(other.cookie, root, 'POST', { workspaceId }, key)).status).toBe(404)
    const created = await request(other.cookie, root, 'POST', data, key)
    expect(created.status).toBe(201)
    const item = (await created.json()) as { id: string; workspaceId: string }
    try {
      const repeat = await request(other.cookie, root, 'POST', data, key)
      expect(repeat.status).toBe(200)
      expect(await repeat.json()).toEqual(item)
      const path = root + '/' + item.id
      const destroy = { action: 'destroy', generation: 0 }
      expect((await request(owner.cookie, path + '/actions', 'POST', destroy)).status).toBe(404)
      expect((await request(other.cookie, path + '/runtime', 'PUT', {})).status).toBe(403)
      expect(
        (await request(other.cookie, path + '/actions', 'POST', { action: 'start', generation: 1 }))
          .status,
      ).toBe(403)
      expect((await request(other.cookie, path + '/agent/actions', 'POST', destroy)).status).toBe(
        403,
      )
      expect(
        await db.select().from(workstations).where(eq(workstations.computerId, item.id)),
      ).toHaveLength(0)
      expect((await request(other.cookie, path + '/actions', 'POST', destroy)).status).toBe(200)
      expect(
        (await request(other.cookie, '/api/cloud/sandbox-workspaces/' + item.workspaceId)).status,
      ).toBe(200)
    } finally {
      await db.delete(cloudComputers).where(eq(cloudComputers.id, item.id))
    }
  })
})
