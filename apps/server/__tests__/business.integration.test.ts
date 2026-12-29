import { AccountCredentials } from '../src/modules/identity/services/account-credentials'
import {
  openAccount,
  resolveAccount,
} from '../src/modules/identity/services/platform-account.service'
import { resolveBearer } from '../src/modules/identity/credentials'
import { friendships, messages } from '../src/db/schema'
import { eq } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { inArray } from 'drizzle-orm'
import { db } from '../src/db'
import { users } from '../src/db/schema'
import { businessFixture } from './fixtures/business'
describe.runIf(process.env.DATABASE_URL)('Ninoid account gateway', () => {
  const { account, call, app, container } = businessFixture()
  type User = Awaited<ReturnType<typeof account>>
  let a: User, b: User, other: User
  beforeAll(async () => {
    ;[a, b, other] = await Promise.all([account(), account(), account()])
  })
  afterAll(async () => {
    if (a && b && other) await db.delete(users).where(inArray(users.id, [a.id, b.id, other.id]))
  })
  it('keeps credential and operator boundaries', async () => {
    expect((await call('', '/friends')).status).toBe(401)
    expect(
      (await a.request('/friends', 'GET', undefined, { authorization: 'Bearer invalid' })).status,
    ).toBe(401)
    expect(
      (
        await a.request(
          '/friends/request',
          'POST',
          { userId: b.id },
          { origin: 'https://foreign.test' },
        )
      ).status,
    ).toBe(403)
    expect((await a.request('/membership/me')).status).toBe(200)
    expect((await a.request('/admin/stats')).status).toBe(403)
    expect((await a.request('/wallet')).status).toBe(200)
    expect((await a.request('/wallet/topup', 'POST', { amount: 100 })).ok).toBe(false)
    expect(app.routes.some((r) => r.path.includes('/api/cloud/studio/'))).toBe(false)
    expect(app.routes.some((r) => r.path.includes('/api/cloud/applications/'))).toBe(true)
  })
  it('follows a creator ID through request, notification, approval and private messages', async () => {
    const sent = await a.request('/friends/request', 'POST', { userId: b.id })
    expect(sent.status).toBe(201)
    const { id } = await sent.json()
    const pending = await b.request('/friends/pending')
    expect(await pending.json()).toMatchObject([{ friendshipId: id, user: { id: a.id } }])
    const inbox = await b.request('/api/v1/notification-center')
    expect((await inbox.json()).items).toContainEqual(
      expect.objectContaining({ target: { type: 'friendRequest', requestId: id } }),
    )
    expect((await other.request('/friends/' + id + '/accept', 'POST', {})).status).toBe(403)
    expect((await b.request('/friends/' + id + '/accept', 'POST', {})).status).toBe(200)
    expect(await (await a.request('/friends')).json()).toMatchObject([{ user: { id: b.id } }])
    const room = await a.request('/channels/dm', 'POST', { userId: b.id })
    expect(room.status).toBe(201)
    const channel = (await room.json()).id
    expect(await (await a.request('/channels/dm')).json()).toContainEqual(
      expect.objectContaining({ id: channel, otherUser: expect.objectContaining({ id: b.id }) }),
    )
    const path = '/channels/' + channel + '/messages'
    const content = randomUUID()
    const message = await a.request(path, 'POST', { content })
    expect(message.status).toBe(201)
    expect(await (await b.request(path)).text()).toContain(content)
    expect([403, 404]).toContain((await other.request(path)).status)
    const rows = await db
      .insert(messages)
      .values(
        [1, 2, 3].map((index) => ({
          channelId: channel,
          authorId: a.id,
          content: 'batch ' + index,
          createdAt: new Date('2030-04-05T00:00:00.000Z'),
        })),
      )
      .returning()
    const first = await (await b.request(path + '?limit=2')).json()
    expect(first.nextCursor).toBeTruthy()
    const second = await (
      await b.request(path + '?limit=2&cursor=' + encodeURIComponent(first.nextCursor))
    ).json()
    expect(new Set([...first.messages, ...second.messages].map((m) => m.id))).toEqual(
      new Set([...rows.map((row) => row.id), (await message.json()).id]),
    )
    const around = await (await b.request(path + '/around/' + rows[0]!.id)).json()
    expect(around.messages).toHaveLength(4)
    expect((await b.request(path + '?cursor=bad')).status).toBe(400)
    const progress = '/channels/' + channel + '/read-state'
    const current = await b.request(progress)
    expect(current.status).toBe(200)
    const state = await current.json()
    expect(state.unreadCount).toBeGreaterThan(0)
    const mark = () =>
      b.request('/channels/' + channel + '/read', 'POST', { messageId: state.latestMessageId })
    expect((await (await mark()).json()).unreadCount).toBe(0)
    await db.update(friendships).set({ status: 'blocked' }).where(eq(friendships.id, id))
    // No owner was recorded on this historical restriction. Neither side
    // may turn it into a user-owned block or remove it.
    expect((await a.request('/friends/blocked/' + b.id, 'PUT', {})).status).toBe(409)
    expect((await a.request('/friends/blocked/' + b.id, 'DELETE')).status).toBe(200)
    expect((await b.request('/friends/blocked/' + a.id, 'DELETE')).status).toBe(200)
    expect((await b.request(progress)).status).toBe(404)
    expect((await mark()).status).toBe(404)
    expect((await a.request('/friends/' + id, 'DELETE')).status).not.toBe(200)
    expect(await (await a.request('/channels/dm')).json()).toEqual([])
    const policy = container.resolve('policyService')
    await expect(policy.requireChannelRead(a.id, channel)).rejects.toMatchObject({ status: 403 })
    expect(await policy.accessibleChannelIds(a.id)).not.toContain(channel)
    expect([403, 404]).toContain((await a.request(path)).status)
    expect([403, 404]).toContain((await b.request(path, 'POST', { content: 'unavailable' })).status)
    expect([403, 409]).toContain(
      (await a.request('/friends/request', 'POST', { userId: b.id })).status,
    )
    await db.update(friendships).set({ status: 'accepted' }).where(eq(friendships.id, id))
    expect((await a.request('/friends/' + id, 'DELETE')).status).toBe(200)
  })
  it('rotates one device exactly once and invalidates both transports on revocation', async () => {
    const u = (await container.resolve('userDao').findById(a.id))!
    const device = await new AccountCredentials(container.cradle).createSessionTokens(u)
    const browser = await openAccount(db, device.accessToken)
    const auth = container.resolve('authService')
    const concurrent = await Promise.allSettled([
      auth.refresh(device.refreshToken),
      auth.refresh(device.refreshToken),
    ])
    expect(concurrent.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    const rotated = concurrent.find((result) => result.status === 'fulfilled')!
    expect(await resolveBearer(container, rotated.value.accessToken)).toMatchObject({
      sessionId: browser.sessionId,
      userId: u.id,
    })
    expect(await resolveAccount(db, browser.raw)).toMatchObject({
      sessionId: browser.sessionId,
      userId: u.id,
    })
    await auth.revokeSession(u.id, browser.sessionId)
    expect(await resolveAccount(db, browser.raw)).toBeFalsy()
    await expect(resolveBearer(container, rotated.value.accessToken)).rejects.toMatchObject({
      status: 401,
    })
    await expect(auth.refresh(rotated.value.refreshToken)).rejects.toMatchObject({ status: 401 })
    expect((await a.request('/account')).status).toBe(200)
  })
  it('serializes simultaneous friend requests and revokes browser access', async () => {
    const pair = await Promise.all([
      a.request('/friends/request', 'POST', { userId: other.id }),
      other.request('/friends/request', 'POST', { userId: a.id }),
    ])
    expect(pair.map((r) => r.status)).toEqual([201, 201])
    const [x, y] = await Promise.all(pair.map((r) => r.json()))
    expect(x.id).toBe(y.id)
    expect([x.status, y.status].sort()).toEqual(['accepted', 'pending'])
    expect((await other.request('/api/auth/sign-out', 'POST', {})).ok).toBe(true)
    expect((await other.request('/wallet')).status).toBe(401)
  })
})
