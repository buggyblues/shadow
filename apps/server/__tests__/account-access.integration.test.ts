import { randomUUID } from 'node:crypto'
import { eq, inArray } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/bootstrap/application'
import { db } from '../src/db'
import {
  accessTickets,
  accountRecovery,
  agents,
  agentTriggers,
  applicationSessions,
  channels,
  cloudComputers,
  messages,
  passwordChangeLogs,
  servers,
  users,
} from '../src/db/schema'
import { signModelProxyToken } from '../src/lib/model-proxy-token'
import { businessFixture } from './fixtures/business'

describe.runIf(process.env.DATABASE_URL)(
  'Human account suspension across active credentials',
  () => {
    const { account, container, call } = businessFixture()
    const full = createApp(businessFixture().container)
    type Client = Awaited<ReturnType<typeof account>>
    let admin: Client, reviewer: Client, observer: Client
    const created: string[] = []
    async function json(req: Promise<Response>, status = 200) {
      const reply = await req
      const value = await reply.json()
      expect(reply.status, value?.code ?? value?.error).toBe(status)
      return value
    }
    const api = (token: string, path: string, method = 'GET', input?: object) =>
      full.request('/api/' + path, {
        method,
        headers: {
          ...(token ? { authorization: 'Bearer ' + token } : {}),
          'content-type': 'application/json',
        },
        body: input ? JSON.stringify(input) : undefined,
      })
    async function member() {
      const input = {
        name: 'Reviewed account',
        email: randomUUID() + '@example.test',
        password: randomUUID(),
      }
      const result = await call('', '/api/auth/sign-up/email', 'POST', input)
      expect(result.ok).toBe(true)
      const id = (await result.json()).user.id
      created.push(id)
      const cookie = result.headers.get('set-cookie')!.split(';')[0]!
      const login = () =>
        api('', 'auth/login', 'POST', { email: input.email, password: input.password })
      const { accessToken, refreshToken } = await json(login())
      const path = '/admin/accounts/' + id + '/access'
      const request = (route: string, method = 'GET', body?: object) =>
        call(cookie, route, method, body)
      return { id, path, request, accessToken, refreshToken, login }
    }
    it('retires model, application, interactive and webhook proofs without removing the machine', async () => {
      const { id: userId, path } = await member()
      const computerId = randomUUID()
      await db.insert(cloudComputers).values({
        userId,
        id: computerId,
        publicId: 'managed-' + computerId,
        workspaceId: randomUUID(),
        requestKey: computerId,
        requestDigest: computerId,
      })
      await db.insert(accessTickets).values({
        userId,
        computerId,
        digest: randomUUID(),
        leaseToken: randomUUID(),
        generation: 1,
        mode: 'terminal',
        expiresAt: new Date(Date.now() + 60000),
      })
      await db
        .insert(applicationSessions)
        .values({ userId, computerId, challenge: randomUUID().replaceAll('-', '').repeat(2) })
      await db.insert(agentTriggers).values({
        userId,
        computerId,
        kind: 'webhook',
        prompt: 'run',
        secretDigest: 'a'.repeat(64),
      })
      const token = signModelProxyToken({ userId })
      const models = () => api(token, 'ai/v1/models')
      expect((await models()).status).toBe(200)
      const paused = await json(admin.request(path, 'POST', command()))
      expect((await models()).status).toBe(401)
      expect(await db.select().from(accessTickets).where(eq(accessTickets.userId, userId))).toEqual(
        [],
      )
      const [grant] = await db
        .select()
        .from(applicationSessions)
        .where(eq(applicationSessions.userId, userId))
      expect(grant?.revokedAt).toBeInstanceOf(Date)
      const [hook] = await db.select().from(agentTriggers).where(eq(agentTriggers.userId, userId))
      expect(hook).toMatchObject({
        active: false,
        issue: 'rotation_required',
        version: 2,
        secretDigest: 'revoked',
      })
      await json(admin.request(path, 'POST', command('active', paused)))
      expect((await models()).status).toBe(401)
      expect(
        await db.select().from(cloudComputers).where(eq(cloudComputers.userId, userId)),
      ).toMatchObject([{ id: computerId, destroyedAt: null }])
    })

    function command(status = 'suspended', previous = { version: 'initial', status: 'active' }) {
      return {
        status,
        expectedVersion: previous.version,
        expectedStatus: previous.status,
        reason: 'Independent account review',
        idempotencyKey: randomUUID(),
      }
    }
    beforeAll(async () => {
      vi.stubEnv('SHADOWOB_DISABLE_RATE_LIMITS', '1')
      ;[admin, reviewer, observer] = await Promise.all([account(), account(), account()])
      created.push(admin.id, reviewer.id, observer.id)
      await db
        .update(users)
        .set({ isAdmin: true })
        .where(inArray(users.id, [admin.id, reviewer.id]))
    })
    afterAll(async () => {
      vi.unstubAllEnvs()
      if (created.length) await db.delete(users).where(inArray(users.id, created))
    })
    it('pages operator data without disclosing another Space, direct chats or retired private inboxes', async () => {
      const { accessToken } = await container
        .resolve('accountCredentials')
        .createSessionTokens((await container.resolve('userDao').findById(admin.id))!)
      const operator = (path: string) => json(api(accessToken, 'admin/' + path))
      const person = await member()
      const serverId = randomUUID()
      const [room, room2, privateRoom, direct] = Array.from({ length: 4 }, () => randomUUID()) as [
        string,
        string,
        string,
        string,
      ]
      await db.insert(servers).values({
        id: serverId,
        ownerId: person.id,
        name: 'Moderation',
        inviteCode: randomUUID().slice(0, 8),
      })
      const [first, second] = [admin.id, person.id].sort() as [string, string]
      await db.insert(channels).values([
        { id: room, serverId, name: 'First', position: 1 },
        { id: room2, serverId, name: 'Second', position: 2 },
        { id: privateRoom, serverId, name: 'Private', topic: 'shadow:buddy-inbox:' + person.id },
        {
          id: direct,
          kind: 'dm',
          name: 'Direct',
          isPrivate: true,
          dmUserAId: first,
          dmUserBId: second,
          dmPairKey: first + ':' + second,
        },
      ])
      const createdAt = new Date()
      await db.insert(messages).values(
        [room, room, room, privateRoom, direct].map((channelId, i) => ({
          channelId,
          authorId: person.id,
          content: 'Message ' + i,
          createdAt,
        })),
      )
      const index = 'servers/' + serverId + '/channels'
      const history = (channelId: string, scope = serverId) =>
        'servers/' + scope + '/channels/' + channelId + '/messages?limit=2'
      await json(api(person.accessToken, 'admin/' + index), 403)
      for (const invalid of [
        'limit=0',
        'offset=-1',
        'limit=1invalid',
        'limit=1&limit=2',
        'offset=2147483648',
      ]) {
        await json(api(accessToken, 'admin/' + index + '?' + invalid), 400)
      }
      const page = await operator(index + '?limit=1')
      expect(page).toMatchObject({
        items: [{ id: room }],
        total: 2,
        limit: 1,
        offset: 0,
        nextOffset: 1,
      })
      expect(await operator(index + '?limit=1&offset=' + page.nextOffset)).toMatchObject({
        items: [{ id: room2 }],
        total: 2,
        offset: 1,
        nextOffset: null,
      })
      for (const path of [history(room, randomUUID()), history(privateRoom), history(direct)])
        expect(await operator(path)).toMatchObject({ messages: [], nextCursor: null })
      const newest = await operator(history(room))
      expect(newest.messages).toHaveLength(2)
      expect(newest.nextCursor).toContain('~')
      const oldest = await operator(
        history(room) + '&cursor=' + encodeURIComponent(newest.nextCursor),
      )
      expect(oldest.nextCursor).toBeNull()
      expect([...oldest.messages, ...newest.messages].map((row) => row.content).sort()).toEqual([
        'Message 0',
        'Message 1',
        'Message 2',
      ])
      await json(api(accessToken, 'admin/' + history(room) + '&cursor=bad-cursor'), 400)

      await db
        .insert(passwordChangeLogs)
        .values([{ userId: person.id }, { userId: person.id }, { userId: admin.id }])
      const logs = await operator('password-logs?limit=1&userId=' + person.id)
      expect(logs).toMatchObject({ total: 2, nextOffset: 1, items: [{ user: { id: person.id } }] })
      expect(Object.keys(logs.items[0].user).sort()).toEqual([
        'displayName',
        'email',
        'id',
        'username',
      ])
      for (const path of [
        'invite-codes',
        'users',
        'bots',
        'servers',
        'space-apps',
        'space-app-catalog',
      ]) {
        const result = await operator(path + '?limit=1')
        expect(result, path).toMatchObject({
          items: expect.any(Array),
          limit: 1,
          offset: 0,
          total: expect.any(Number),
          nextOffset: result.total > 1 ? 1 : null,
        })
      }
    })
    it('serializes reviews, preserves the profile and financial restrictions, and never restores old credentials', async () => {
      const person = await member()
      const { id, path, request, accessToken, refreshToken, login } = person
      const before = await json(api(accessToken, 'auth/me'))
      const pat = await json(
        api(accessToken, 'tokens', 'POST', { name: 'Access test', scope: 'user:read' }),
        201,
      )
      const agent = await json(
        request('/bots', 'POST', {
          name: 'Companion',
          username: 'b_' + randomUUID().slice(0, 12),
        }),
        201,
      )
      created.push(agent.userId)
      const rotate = (token: string) => json(api(token, 'bots/' + agent.id + '/token', 'POST', {}))
      const bot = await rotate(accessToken)
      await json(api(pat.token, 'auth/me'))
      await json(api(bot.token, 'auth/me'))
      const current = await container.resolve('userDao').findById(id)
      await container
        .resolve('passwordRecovery')
        .issue(current!, randomUUID(), new Date(Date.now() + 300000))
      await db.update(users).set({ economyStatus: 'frozen' }).where(eq(users.id, id))
      expect(await json(admin.request(path))).toMatchObject({
        status: 'active',
        version: 'initial',
        entries: [],
      })
      expect((await observer.request(path)).status).toBe(403)
      expect((await observer.request(path, 'POST', command())).status).toBe(403)
      for (const protectedId of [admin.id, reviewer.id])
        expect(
          (await admin.request('/admin/accounts/' + protectedId + '/access', 'POST', command()))
            .status,
        ).toBe(403)
      expect(
        (await admin.request('/admin/accounts/' + agent.userId + '/access', 'POST', command()))
          .status,
      ).toBe(404)
      const suspend = command()
      const attempts = await Promise.all([
        admin.request(path, 'POST', suspend),
        reviewer.request(path, 'POST', command()),
      ])
      expect(attempts.map((r) => r.status).sort()).toEqual([200, 409])
      const saved = await attempts.find((r) => r.status === 200)!.json()
      expect(saved).toMatchObject({
        status: 'suspended',
        entries: [{ status: 'suspended', previous: 'active' }],
      })
      expect(
        await json(admin.request('/admin/accounts?accessStatus=suspended&q=' + id)),
      ).toMatchObject({
        items: [{ userId: id, economyStatus: 'frozen', suspendedAt: saved.suspendedAt }],
      })
      expect((await login()).status).toBe(401)
      await expect(
        container.resolve('accountCredentials').createSessionTokens(current!),
      ).rejects.toMatchObject({ status: 401 })
      expect(await db.select().from(accountRecovery).where(eq(accountRecovery.userId, id))).toEqual(
        [],
      )
      const rejected = async () => {
        expect((await request('/account')).status).toBe(401)
        for (const token of [accessToken, pat.token, bot.token])
          expect((await api(token, 'auth/me')).status).toBe(401)
        expect((await api('', 'auth/refresh', 'POST', { refreshToken })).status).toBe(401)
      }
      await rejected()
      expect((await admin.request(path, 'POST', command('active'))).status).toBe(409)
      const restore = command('active', saved)
      const state = await json(reviewer.request(path, 'POST', restore))
      expect(state.status).toBe('active')
      expect(state.entries).toHaveLength(2)
      expect(await json(reviewer.request(path, 'POST', restore))).toEqual(state)
      expect(
        (await reviewer.request(path, 'POST', { ...restore, reason: 'Another request' })).status,
      ).toBe(409)
      if (attempts[0]!.ok) expect(await json(admin.request(path, 'POST', suspend))).toEqual(state)
      await rejected()
      const restored = await json(login())
      expect((await json(api(restored.accessToken, 'auth/me'))).displayName).toBe(
        before.displayName,
      )
      expect((await container.resolve('userDao').findById(id))!.economyStatus).toBe('frozen')
      const replacement = await rotate(restored.accessToken)
      await json(api(replacement.token, 'auth/me'))
      expect((await api(bot.token, 'auth/me')).status).toBe(401)
      expect(await db.select({ id: agents.id }).from(agents).where(eq(agents.ownerId, id))).toEqual(
        [{ id: agent.id }],
      )
    })
    it('rolls back an unaudited suspension and requires an explicit versioned command on both deployments', async () => {
      const person = await member()
      const operator = await container
        .resolve('accountCredentials')
        .createSessionTokens((await container.resolve('userDao').findById(admin.id))!)
      const before = await json(api(person.accessToken, 'auth/me'))
      const pat = await json(
        api(person.accessToken, 'tokens', 'POST', { name: 'Rollback', scope: 'user:read' }),
        201,
      )
      const failure = vi
        .spyOn(container.resolve('economyAuditService'), 'record')
        .mockRejectedValueOnce(Error('Simulated audit interruption'))
      try {
        expect((await admin.request(person.path, 'POST', command())).status).toBe(500)
      } finally {
        failure.mockRestore()
      }
      await json(person.request('/account'))
      await json(api(pat.token, 'auth/me'))
      expect((await json(admin.request(person.path))).entries).toHaveLength(0)
      expect((await api(operator.accessToken, 'admin/users/' + person.id, 'DELETE')).status).toBe(
        404,
      )
      expect((await json(admin.request(person.path))).entries).toHaveLength(0)
      const input = command()
      const suspend = () => api(operator.accessToken, person.path.slice(1), 'POST', input)
      await json(suspend())
      await json(suspend())
      expect((await api(pat.token, 'auth/me')).status).toBe(401)
      expect((await person.request('/account')).status).toBe(401)
      expect((await json(admin.request(person.path))).entries).toMatchObject([
        { operatorId: admin.id, previous: 'active', status: 'suspended' },
      ])
      const row = await container.resolve('userDao').findById(person.id)
      expect(row!.displayName).toBe(before.displayName)
      expect(row!.suspendedAt).toBeTruthy()
    })
  },
)
