import { installComputeOwners } from './fixtures/compute-owners'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { drizzle } from 'drizzle-orm/postgres-js'
import { Hono } from 'hono'
import postgres from 'postgres'
import { expect, it, vi } from 'vitest'
import * as schema from '../src/db/schema'
import { privateHomeControl } from '../src/modules/compute/routes/private-home.handler'
import {
  type AccessGrant,
  issueAccess,
} from '../src/modules/compute/services/computer-access.service'
import {
  readHome,
  retainsLogins,
  writeHome,
  markLoginFailure,
} from '../src/modules/compute/services/computer-home'

it.skipIf(!process.env.DATABASE_URL)(
  'fences retained login state across restarts, role changes, replay, logout and removal',
  async () => {
    const ns = 'logins_' + randomUUID().replaceAll('-', '')
    const client = postgres(process.env.DATABASE_URL!, {
      connection: { search_path: ns },
      onnotice: () => {},
    })
    const db = drizzle(client, { schema })
    const dir = await mkdtemp(join(tmpdir(), 'home-login-'))
    const g: AccessGrant = {
      id: randomUUID(),
      workspaceId: randomUUID(),
      userId: randomUUID(),
      lease: randomUUID(),
      hostingId: null,
      mode: 'desktop',
      port: null,
      generation: 1,
      spec: { cpu: 1, memoryMiB: 1536, diskMiB: 512, idleMinutes: 0 },
    }
    const other = randomUUID()
    try {
      await writeFile(join(dir, 'root'), randomBytes(32), { mode: 0o600 })
      vi.stubEnv('SHADOW_PRIVATE_HOME_KEY_FILE', join(dir, 'root'))
      await client.unsafe('create schema ' + ns)
      await installComputeOwners(client, g.userId, other)
      for (const name of [
        'cloud_computers',
        'cloud_workstations',
        'cloud_private_home_policy',
        'cloud_computer_private_homes',
        'cloud_access_tickets',
        'cloud_hostings',
        'cloud_harness_leases',
        'cloud_studio_hostings',
      ])
        await client.unsafe('create table ' + name + ' (like public.' + name + ' including all)')
      await client`insert into cloud_computers(id,user_id,public_id,workspace_id,request_key,request_digest)
    values(${g.id},${g.userId},'home',${g.workspaceId},${randomUUID()},${'a'.repeat(64)})`
      await client`insert into cloud_workstations(computer_id,desired,phase,cpu,memory_mib,disk_mib,idle_minutes)
      values(${g.id},'stopped','stopped',1,1536,512,0)`
      const api = new Hono()
      api.use('*', async (c, next) => {
        const account = {
          sessionId: randomUUID(),
          userId: c.req.header('x-other') ? other : g.userId,
          username: 'tester',
          email: 'tester@example.test',
          createdAt: new Date(),
          expiresAt: new Date(Date.now() + 10000),
        }
        c.set('user', { ...account, typ: 'access', tokenKind: 'jwt' })
        if (!c.req.header('x-worker')) c.set('platformAccount', account)
        await next()
      })
      api.route('/', privateHomeControl(db))
      const call = (body?: unknown, headers: Record<string, string> = {}) =>
        api.request('/' + g.id + '/private-home', {
          method: body ? 'PUT' : 'GET',
          headers,
          body: body ? JSON.stringify(body) : undefined,
        })
      for (const [id, access] of [
        [g.id, 'desktop'],
        [g.id, 'workspace'],
        [randomUUID(), 'desktop'],
      ]) {
        await client`insert into cloud_studio_hostings(computer_id,hosting_id,user_id,project_id,bot_id,intent,revision,model,request_digest,computer_access)
       values(${id},${randomUUID()},${g.userId},'prj',${'agent-' + randomUUID().replaceAll('-', '')},${randomUUID()},1,'openai/approved',${'1'.repeat(64)},${access})`
      }
      const granted = async () =>
        (
          await client`select 1 from cloud_studio_hostings where computer_id=${g.id} and computer_access<>'isolated'`
        ).length
      const retain = { generation: 1, action: 'retain' }
      expect((await call(retain, { 'x-other': 'yes' })).status).toBe(404)
      expect((await call(retain, { 'x-worker': 'yes' })).status).toBe(401)
      expect((await call({ ...retain, owner: g.userId })).status).toBe(400)
      expect(await granted()).toBe(2)
      expect(await (await call(retain)).json()).toEqual({ generation: 2, enabled: true })
      expect((await call(retain)).status).toBe(409)
      expect(await granted()).toBe(0)
      expect(
        await client`select 1 from cloud_studio_hostings where computer_id<>${g.id} and computer_access='desktop'`,
      ).toHaveLength(1)
      g.generation = 2
      const start = () =>
        client`update cloud_workstations set desired='running',phase='ready',daemon='lab',token=${g.lease},epoch=generation,expires_at=clock_timestamp()+interval '1 minute'`
      await start()
      expect(await retainsLogins(db, g)).toBe(true)
      await markLoginFailure(db, { ...g, lease: randomUUID() })
      expect((await client`select issue from cloud_workstations`)[0]?.issue).toBeNull()
      await markLoginFailure(db, g)
      expect((await client`select issue from cloud_workstations`)[0]?.issue).toBe('save_failed')
      const ticket = () =>
        issueAccess(
          db,
          g.userId,
          g.id,
          { mode: 'desktop' },
          new Map([['lab', 'ws://127.0.0.1/access']]),
          false,
        )
      expect(await ticket()).toBeDefined()
      await client`update cloud_workstations set expires_at=clock_timestamp()+interval '16 seconds'`
      expect(await ticket()).toBeUndefined()
      // Recovering is not released. No second writer before lease expiration.
      expect(await retainsLogins(db, g)).toBe(true)
      await start()
      vi.stubEnv('SHADOW_SESSION_KEY_FILE', join(dir, 'root'))
      await expect(readHome(db, g)).rejects.toThrow('Dedicated')
      vi.stubEnv('SHADOW_SESSION_KEY_FILE', undefined)
      expect((await call({ generation: 2, action: 'forget' })).status).toBe(409)
      const original = Buffer.from('opaque-test-login-' + randomUUID())
      await writeHome(db, g, original)
      const [snapshot] = await client`select sealed from cloud_computer_private_homes`
      expect(snapshot!.sealed.subarray(0, 4).toString()).toBe('NPH3')
      await writeFile(join(dir, 'wrong'), randomBytes(32), { mode: 0o600 })
      vi.stubEnv('SHADOW_PRIVATE_HOME_KEY_FILE', join(dir, 'wrong'))
      await expect(readHome(db, g)).rejects.toThrow('Inactive')
      await expect(writeHome(db, g, Buffer.from('unsafe replacement'))).rejects.toThrow('Inactive')
      vi.stubEnv('SHADOW_PRIVATE_HOME_KEY_FILE', join(dir, 'root'))
      expect(await readHome(db, g)).toEqual(original)
      for (const offset of [6, 64, 97]) {
        await client`update cloud_computer_private_homes set sealed=set_byte(sealed,${offset},255-get_byte(sealed,${offset}))`
        await expect(readHome(db, g)).rejects.toThrow('authentication')
        await client`update cloud_computer_private_homes set sealed=${snapshot!.sealed}`
      }
      expect(snapshot!.sealed.includes(original)).toBe(false)
      const previous = { ...g }
      g.lease = randomUUID()
      await start()
      await expect(writeHome(db, previous, original)).rejects.toThrow('lease')
      await expect(readHome(db, { ...g, userId: other })).rejects.toThrow('lease')
      await expect(readHome(db, { ...g, workspaceId: other })).rejects.toThrow('lease')
      await expect(readHome(db, { ...g, hostingId: other })).rejects.toThrow('Invalid')
      expect(await readHome(db, g)).toEqual(original)
      const view = await (await call()).json()
      expect(view).toEqual({
        generation: 2,
        enabled: true,
        available: true,
        canChange: false,
        savedAt: expect.any(Number),
        hasData: true,
      })
      await writeHome(db, g, Buffer.from('signed out'))
      await client`update cloud_computer_private_homes set sealed=${snapshot!.sealed}`
      await expect(readHome(db, g)).rejects.toThrow(/authenticat/)
      await client`update cloud_workstations set desired='stopped',phase='stopped',token=null,daemon=null,epoch=null,expires_at=null`
      expect(await (await call({ generation: 2, action: 'forget' })).json()).toEqual({
        generation: 3,
        enabled: false,
      })
      expect(await client`select 1 from cloud_computer_private_homes`).toHaveLength(0)
      expect(await granted()).toBe(0)
      expect((await call({ ...retain, generation: 3 })).status).toBe(200)
      g.generation = 4
      await start()
      expect(await readHome(db, g)).toHaveLength(0)
      await client`insert into cloud_computer_private_homes values(${g.id},${snapshot!.sealed})`
      await expect(readHome(db, g)).rejects.toThrow(/authentication/)
      await client`update cloud_computers set destroyed_at=now()`
      await expect(writeHome(db, g, original)).rejects.toThrow('lease')
    } finally {
      vi.unstubAllEnvs()
      await client.unsafe('drop schema if exists ' + ns + ' cascade')
      await client.end()
      await rm(dir, { recursive: true, force: true })
    }
  },
)
