import { resolveExternalAccount } from '../src/modules/integrations/services/platform-federation'
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../src/bootstrap/application'
import { db } from '../src/db'
import { users, userSessions, accountRecovery, passwordChangeLogs } from '../src/db/schema'
import { signAccessToken, signRefreshToken } from '../src/lib/jwt'
import { openAccount } from '../src/modules/identity/services/platform-account.service'
import { businessFixture } from './fixtures/business'

describe.runIf(process.env.DATABASE_URL)('One user and device directory across both APIs', () => {
  const { call, container } = businessFixture()
  const full = createApp(container)
  const credentials = container.resolve('accountCredentials')
  const input = { email: randomUUID() + '@example.test', password: randomUUID() }
  const request = (token: string, path: string, method = 'GET', data?: object, apiKey = false) =>
    full.request('/api/' + path, {
      headers: {
        ...(apiKey ? { 'x-api-key': token } : { authorization: 'Bearer ' + token }),
        'content-type': 'application/json',
      },
      method,
      body: data ? JSON.stringify(data) : undefined,
    })
  let id: string
  beforeAll(async () => {
    const user = await credentials.registerUser(input)
    id = user.id
  })
  afterAll(async () => {
    if (id) await db.delete(users).where(eq(users.id, id))
  })
  it('accepts a live human session, never a detached refresh or access token', async () => {
    const legacy = signAccessToken({ userId: id })
    expect((await request(legacy, 'auth/me')).status).toBe(401)
    const detached = await call('', '/api/cloud/computers', 'GET', undefined, {
      authorization: 'Bearer ' + legacy,
    })
    expect(detached.status).toBe(401)
    expect(await detached.json()).toMatchObject({ code: 'AUTHENTICATION_REQUIRED' })
    expect((await request(legacy, 'ai/v1/models', 'GET', undefined, true)).status).toBe(401)
    const response = await full.request('/api/auth/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: signRefreshToken({ userId: id }) }),
    })
    expect(response.status).toBe(401)
    expect(await db.select().from(userSessions).where(eq(userSessions.userId, id))).toEqual([])
  })
  it('lists bearer and cookie devices once, and revokes API-key header access with the same id', async () => {
    const current = await call('', '/api/auth/sign-in/email', 'POST', input)
    expect(current.status).toBe(200)
    const cookie = current.headers.get('set-cookie')!.split(';')[0]!
    const peer = await credentials.createSessionTokens(await credentials.verifyPassword(input))
    const list = await call(cookie, '/api/v1/sessions')
    const { items } = await list.json()
    expect(items).toHaveLength(2)
    expect(items.map((s: { current: boolean }) => s.current).sort()).toEqual([false, true])
    const computer = () =>
      call(cookie, '/api/cloud/computers', 'GET', undefined, {
        authorization: 'Bearer ' + peer.accessToken,
      })
    // The independent account deployment requires its own cookie. An explicit
    // bearer must not inherit authority from a different browser session.
    expect(await (await computer()).json()).toMatchObject({ code: 'AUTHENTICATION_REQUIRED' })
    const sdk = items.find((s: { id: string }) => s.id === peer.sessionId)
    expect(sdk.expiresAt).toBeGreaterThan(Date.now() / 1000)
    expect((await request(peer.accessToken, 'ai/v1/models', 'GET', undefined, true)).status).toBe(
      200,
    )
    expect((await call(cookie, '/api/v1/sessions/' + peer.sessionId, 'DELETE')).status).toBe(204)
    expect((await request(peer.accessToken, 'ai/v1/models', 'GET', undefined, true)).status).toBe(
      401,
    )
    expect(await (await computer()).json()).toMatchObject({ code: 'AUTHENTICATION_REQUIRED' })
    expect((await request(peer.accessToken, 'auth/me')).status).toBe(401)
    await expect(container.resolve('authService').refresh(peer.refreshToken)).rejects.toMatchObject(
      { status: 401 },
    )
    expect((await call(cookie, '/api/v1/me')).status).toBe(200)
    expect((await call(cookie, '/api/auth/sign-out', 'POST', {})).ok).toBe(true)
  })
  it('rotates credentials once, preserves only the caller, retires pending reset and blocks stale logins', async () => {
    const user = await credentials.verifyPassword(input)
    const current = await credentials.createSessionTokens(user)
    const second = await credentials.createSessionTokens(user)
    const browser = await openAccount(db, second.accessToken)
    const cookie = 'shadow-session-token-local=' + browser!.raw
    await container
      .resolve('passwordRecovery')
      .issue(user, randomUUID(), new Date(Date.now() + 600000))
    const rotate = (oldPassword: string, newPassword: string) =>
      request(current.accessToken, 'auth/password', 'PUT', { oldPassword, newPassword })
    expect((await rotate(input.password, '长'.repeat(25))).status).toBe(400)
    expect((await rotate(randomUUID(), randomUUID())).status).toBe(400)
    expect((await call(cookie, '/api/v1/me')).status).toBe(200)
    const candidates = [randomUUID(), randomUUID()]
    const outcomes = await Promise.all(candidates.map((p) => rotate(input.password, p)))
    expect(outcomes.filter((r) => r.ok)).toHaveLength(1)
    expect([400, 409]).toContain(outcomes.find((r) => !r.ok)!.status)
    const updated = candidates[outcomes.findIndex((r) => r.ok)]!
    await expect(
      credentials.verifyPassword({ ...input, password: updated }),
    ).resolves.toMatchObject({ id })
    await expect(credentials.verifyPassword(input)).rejects.toMatchObject({ status: 401 })
    await expect(credentials.createSessionTokens(user)).rejects.toMatchObject({ status: 401 })
    expect((await call(cookie, '/api/v1/me')).status).toBe(401)
    expect((await request(second.accessToken, 'auth/me')).status).toBe(401)
    await expect(
      container.resolve('authService').refresh(second.refreshToken),
    ).rejects.toMatchObject({ status: 401 })
    expect((await request(current.accessToken, 'auth/me')).status).toBe(200)
    expect(await db.select().from(accountRecovery).where(eq(accountRecovery.userId, id))).toEqual(
      [],
    )
    const events = await db
      .select()
      .from(passwordChangeLogs)
      .where(eq(passwordChangeLogs.userId, id))
    expect(events.filter((e) => e.success)).toHaveLength(1)
    expect(events.some((e) => !e.success)).toBe(true)
  })
  it('allows the first-party device to manage only its own sign-in methods', async () => {
    const u = await credentials.registerUser({
      email: randomUUID() + '@example.test',
      password: input.password,
    })
    try {
      const peer = await credentials.createSessionTokens(u)
      const browser = await openAccount(db, peer.accessToken)
      const cookie = 'shadow-session-token-local=' + browser!.raw
      await resolveExternalAccount(
        db,
        { provider: 'github', name: 'Account', subject: randomUUID(), email: u.email },
        { userId: u.id, sessionId: peer.sessionId },
      )
      const linked = await call(cookie, '/account/oauth/accounts')
      expect(linked.status).toBe(200)
      const [link] = await linked.json()
      expect(link).toMatchObject({ provider: 'github', providerEmail: u.email })
      const other = await credentials.createSessionTokens(
        (await container.resolve('userDao').findById(id))!,
      )
      expect(
        (await request(other.accessToken, 'auth/oauth/accounts/' + link.id, 'DELETE')).status,
      ).toBe(404)
      expect((await call(cookie, '/account/oauth/accounts/' + link.id, 'DELETE')).status).toBe(200)
      expect(await (await call(cookie, '/account/oauth/accounts')).json()).toEqual([])
      const newPassword = randomUUID()
      const changed = await call(cookie, '/account/password', 'PUT', {
        oldPassword: input.password,
        newPassword,
      })
      expect(changed.status).toBe(200)
      await expect(
        credentials.verifyPassword({ email: u.email, password: newPassword }),
      ).resolves.toMatchObject({ id: u.id })
      expect((await call(cookie, '/api/v1/me')).status).toBe(200)
    } finally {
      await db.delete(users).where(eq(users.id, u.id))
    }
  })
})
