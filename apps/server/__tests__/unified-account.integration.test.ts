import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { eq, inArray, sql } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/bootstrap/application'
import { db } from '../src/db'
import { users, servers, userSessions, wallets, accountProfiles } from '../src/db/schema'
import { businessFixture } from './fixtures/business'
import { accountFixture } from './fixtures/account-site'

describe.runIf(process.env.DATABASE_URL)(
  'A single identity for the SDK, browser and Ninoid creator directory',
  () => {
    const { container, call } = businessFixture()
    const api = createApp(container)
    const ids: string[] = []
    const rest = (path: string, body?: object, token?: string, method = body ? 'POST' : 'GET') =>
      api.request('/api/auth/' + path, {
        method,
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: 'Bearer ' + token } : {}),
          'x-real-ip': '2001:db8::' + randomUUID().slice(0, 4),
        },
        body: body ? JSON.stringify(body) : undefined,
      })
    const cookie = (response: Response) => response.headers.get('set-cookie')!.split(';')[0]!
    const profile = (id: string) =>
      db.execute(sql`select id,handle,payload,role from platform_creators where id=${id}`)
    const seed = () => ({
      username: 'join' + randomUUID().replaceAll('-', '').slice(0, 14),
      email: randomUUID() + '@example.test',
      password: randomUUID(),
    })
    afterEach(async () => {
      vi.unstubAllEnvs()
      if (ids.length) await db.delete(users).where(inArray(users.id, ids.splice(0)))
    })
    for (const first of ['browser', 'sdk']) {
      it(
        'provisions once starting from ' +
          first +
          ' and propagates profile edits and revocations in both directions',
        async () => {
          vi.stubEnv('SHADOW_SIGNUP_REWARDS', '0')
          const input = seed()
          const browser = first === 'browser'
          const response = browser
            ? await call('', '/api/auth/sign-up/email', 'POST', { ...input, name: 'Primary' })
            : await rest('register', { ...input, displayName: 'Primary' })
          expect(response.status).toBe(browser ? 200 : 201)
          const firstLogin = await response.json()
          const id = firstLogin.user.id
          ids.push(id)
          expect(await profile(id)).toMatchObject([
            { id, role: 'member', handle: input.username, payload: { name: 'Primary' } },
          ])
          expect(await db.select().from(servers).where(eq(servers.ownerId, id))).toMatchObject([
            { isPublic: false },
          ])
          expect(await db.select().from(wallets).where(eq(wallets.userId, id))).toEqual([])
          const auth = { email: '  ' + input.email.toUpperCase() + ' ', password: input.password }
          expect(
            (browser
              ? await rest('register', auth)
              : await call('', '/api/auth/sign-up/email', 'POST', { ...auth, name: 'Duplicate' })
            ).status,
          ).toBe(409)
          const session = browser
            ? response
            : await call('', '/api/auth/sign-in/email', 'POST', auth)
          const sdk = browser
            ? await (
                await rest('login', { email: input.username, password: input.password })
              ).json()
            : firstLogin
          expect(sdk.user.id).toBe(id)
          const opaque = cookie(session)
          if (browser) expect(Object.keys(firstLogin)).toEqual(['user'])
          const me = () => call(opaque, '/api/v1/me')
          expect(await (await me()).json()).toMatchObject({ id, name: 'Primary' })
          expect((await rest('me', { displayName: 'SDK' }, sdk.accessToken, 'PATCH')).status).toBe(
            200,
          )
          expect(await (await me()).json()).toMatchObject({ name: 'SDK' })
          const handle = 'new-' + input.username
          expect(
            (await call(opaque, '/api/v1/me', 'PATCH', { name: 'Studio', handle })).status,
          ).toBe(200)
          expect(await (await rest('me', undefined, sdk.accessToken)).json()).toMatchObject({
            id,
            displayName: 'Studio',
            username: input.username,
          })
          expect(await profile(id)).toMatchObject([{ id, handle, payload: { name: 'Studio' } }])
          expect((await rest('login', { email: handle, password: input.password })).status).toBe(
            401,
          )
          const devices = await db.select().from(userSessions).where(eq(userSessions.userId, id))
          expect(devices).toHaveLength(2)
          const human = devices.find((row) => row.credentialExpiresAt === null)!
          const client = devices.find((row) => row.credentialExpiresAt !== null)!
          if (browser) {
            expect(
              (await rest('sessions/' + human.id, undefined, sdk.accessToken, 'DELETE')).status,
            ).toBe(200)
            expect((await me()).status).toBe(401)
            expect((await rest('me', undefined, sdk.accessToken)).status).toBe(200)
          } else {
            expect((await call(opaque, '/api/v1/sessions/' + client.id, 'DELETE')).status).toBe(204)
            expect((await rest('me', undefined, sdk.accessToken)).status).toBe(401)
            expect((await rest('refresh', { refreshToken: sdk.refreshToken })).status).toBe(401)
            expect((await me()).status).toBe(200)
          }
        },
      )
    }
    it('enforces one credential policy and rejects removed aliases without creating accounts', async () => {
      const input = seed()
      for (const invalid of [
        { password: 'short-pwd11' },
        { password: '测'.repeat(25) },
        { referralCode: 'abc' },
      ]) {
        const bad = { ...input, ...invalid }
        expect((await rest('register', bad)).status).toBe(400)
        expect(
          (await call('', '/api/auth/sign-up/email', 'POST', { ...bad, name: 'Invalid' })).status,
        ).toBe(400)
      }
      expect(await db.select().from(users).where(eq(users.email, input.email))).toEqual([])
    })
    it('races two entrypoints for a canonical address with a single welcome credit', async () => {
      vi.stubEnv('SHADOW_SIGNUP_REWARDS', '1')
      const input = seed()
      const responses = await Promise.all([
        rest('register', input),
        call('', '/api/auth/sign-up/email', 'POST', {
          ...input,
          name: 'Race',
          username: 'r' + input.username,
          email: input.email.toUpperCase(),
        }),
      ])
      const rows = await db.select().from(users).where(eq(users.email, input.email))
      ids.push(...rows.map((r) => r.id))
      expect(responses.map((r) => r.ok).sort()).toEqual([false, true])
      expect(responses.find((r) => !r.ok)?.status).toBe(409)
      expect(rows).toHaveLength(1)
      const id = rows[0]!.id
      expect(await db.select().from(servers).where(eq(servers.ownerId, id))).toHaveLength(1)
      expect(
        await db.select().from(accountProfiles).where(eq(accountProfiles.userId, id)),
      ).toHaveLength(1)
      expect(await db.select().from(wallets).where(eq(wallets.userId, id))).toMatchObject([
        { balance: 1000 },
      ])
    })
    it('upgrades existing humans without reassigning handles, publishing Bots or picking a duplicate email owner', async () => {
      const site = await accountFixture('https://directory.localhost')
      const q = site.client
      try {
        await q.unsafe(
          'drop trigger users_provision_account on users; drop function on_account_created(); drop function provision_account_profile(uuid,text); drop index users_login_address',
        )
        const first = randomUUID(),
          second = randomUUID(),
          bot = randomUUID()
        await q`insert into users(id,username,email,password_hash,is_bot) values
    (${first},'preserved','original@test.example','!',false),(${second},'claimed','peer@test.example','!',false),(${bot},'helper','agent@test.example','!',true)`
        await q`insert into account_profiles(user_id,handle,role) values(${first},'claimed','curator')`
        const parts = (
          await readFile(
            new URL('../src/db/migrations/0201_account_directory.sql', import.meta.url),
            'utf8',
          )
        ).split('--> statement-breakpoint')
        for (const part of parts) await q.unsafe(part)
        expect(await q`select handle,role from account_profiles where user_id=${first}`).toEqual([
          { handle: 'claimed', role: 'curator' },
        ])
        expect(await q`select handle,role from account_profiles where user_id=${second}`).toEqual([
          { handle: expect.stringMatching(/^user-/), role: 'member' },
        ])
        expect(await q`select id from platform_creators where id=${bot}`).toEqual([])
        await expect(
          q`insert into users(username,email,password_hash) values('newlogin','PEER@test.example','!')`,
        ).rejects.toMatchObject({ code: '23505' })
        await q`create temp table users(email text,is_bot boolean)`
        await q`insert into users values('same@example.test',false),('Same@example.test ',false)`
        await expect(q.unsafe(parts[0]!)).rejects.toThrow(/AMBIGUOUS_ACCOUNT_EMAIL/)
      } finally {
        await site.close()
      }
    })
  },
)
