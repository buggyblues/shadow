import { randomUUID } from 'node:crypto'
import { eq, inArray } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { db } from '../src/db'
import { users } from '../src/db/schema'
import { businessFixture } from './fixtures/business'

describe.runIf(process.env.DATABASE_URL)('First-party contact controls', () => {
  const { account } = businessFixture()
  type User = Awaited<ReturnType<typeof account>>
  let a: User, b: User, c: User
  const read = async (call: Promise<Response>, status = 200) => {
    const result = await call
    const value = await result.json()
    expect(result.status, value.code).toBe(status)
    return value
  }
  const invite = (who: User, peer: User) =>
    who.request('/friends/request', 'POST', { userId: peer.id })
  const block = (who: User, peer: User) => who.request('/friends/blocked/' + peer.id, 'PUT', {})
  const undo = (who: User, peer: User) => who.request('/friends/blocked/' + peer.id, 'DELETE')
  const blocked = async (who: User) => (await read(who.request('/friends/blocked'))).items
  beforeAll(async () => {
    ;[a, b, c] = await Promise.all([account(), account(), account()])
  })
  afterAll(async () => {
    if (c) await db.delete(users).where(inArray(users.id, [a.id, b.id, c.id]))
  })
  it('matches public names only, respects both block directions, and does not expose presence', async () => {
    const username = 'find_' + randomUUID().slice(0, 8)
    const alias = '海盐' + randomUUID().slice(0, 6)
    const [target] = await db
      .update(users)
      .set({ username, displayName: alias })
      .where(eq(users.id, b.id))
      .returning()
    const find = (text: string, who = a) =>
      read(who.request('/friends/search?q=' + encodeURIComponent(text)))
    const visible = { username, displayName: alias, id: b.id, avatarUrl: null }
    expect(await find(alias)).toEqual([visible])
    expect(await find('@' + username.toUpperCase())).toEqual([visible])
    expect(await find('@' + alias)).toEqual([])
    expect(await find(username, b)).toEqual([])
    expect(await find(target!.email)).toEqual([])
    expect(await find('%_')).toEqual([])
    await read(block(c, b))
    expect(await find(username, c)).toEqual([])
    await read(undo(c, b))
    await read(block(b, c))
    expect(await find(username, c)).toEqual([])
    await read(undo(b, c))
    await db.update(users).set({ suspendedAt: new Date() }).where(eq(users.id, b.id))
    try {
      expect(await find(username)).toEqual([])
    } finally {
      await db.update(users).set({ suspendedAt: null }).where(eq(users.id, b.id))
    }
  })

  it('uses account IDs and verifies availability at both request and acceptance', async () => {
    await read(a.request('/friends/request', 'POST', { username: 'name' }), 400)
    const pending = await read(invite(a, b), 201)
    const suspended = (value: Date | null) =>
      db.update(users).set({ suspendedAt: value }).where(eq(users.id, a.id))
    await suspended(new Date())
    try {
      await read(invite(c, a), 404)
      await read(b.request('/friends/' + pending.id + '/accept', 'POST', {}), 404)
    } finally {
      await suspended(null)
    }
    await read(a.request('/friends/sent/' + pending.id, 'DELETE'))
  })
  it('removes a withdrawn invitation from notifications and hides contact lists', async () => {
    const pending = await read(invite(a, b), 201)
    const path = '/friends/sent/' + pending.id
    const incoming = async () => (await read(b.request('/api/v1/notification-center'))).items
    expect(await incoming()).toContainEqual(
      expect.objectContaining({ target: { type: 'friendRequest', requestId: pending.id } }),
    )
    await read(b.request(path, 'DELETE'), 404)
    await read(c.request(path, 'DELETE'), 404)
    await read(a.request(path, 'DELETE'))
    expect(await incoming()).toEqual([])
    expect(await read(a.request('/friends/sent'))).toEqual([])
    await read(block(a, a), 400)
    await read(a.request('/channels/dm', 'POST', { userId: a.id.toUpperCase() }), 400)
    await read(a.request('/friends/blocked/' + randomUUID(), 'PUT', {}), 404)
    await read(block(a, c))
    await read(block(a, b))
    const page = await read(a.request('/friends/blocked?limit=1'))
    expect(page.nextOffset).toBe(1)
    const more = await read(a.request('/friends/blocked?limit=1&offset=1'))
    expect(more.nextOffset).toBeNull()
    expect(new Set([...page.items, ...more.items].map((row) => row.userId))).toEqual(
      new Set([b.id, c.id]),
    )
    expect(await blocked(c)).toEqual([])
    await read(undo(a, c))
    await read(undo(a, b))
  })
  it('serializes both block directions with incoming requests, never restores a removed relationship', async () => {
    const request = await read(invite(b, a), 201)
    await read(a.request('/friends/' + request.id + '/accept', 'POST', {}))
    const dm = await read(b.request('/channels/dm', 'POST', { userId: a.id }), 201)
    const reversed = await read(
      a.request('/channels/dm', 'POST', { userId: b.id.toUpperCase() }),
      201,
    )
    expect(reversed.id).toBe(dm.id)
    const prefix = '/channels/' + dm.id
    const message = await read(
      b.request(prefix + '/messages', 'POST', { content: 'hello', clientId: randomUUID() }),
      201,
    )
    const unread = async (who: User) =>
      (await read(who.request('/channels/dm'))).find((room: { id: string }) => room.id === dm.id)
        .unreadCount
    expect(await unread(a)).toBe(1)
    expect(await unread(b)).toBe(0)
    await read(a.request(prefix + '/read', 'POST', { messageId: message.id }))
    expect(await unread(a)).toBe(0)
    await Promise.all(Array.from({ length: 10 }, (_, i) => read(i % 2 ? block(a, b) : block(b, a))))
    expect(await blocked(a)).toMatchObject([{ userId: b.id }])
    expect(await blocked(b)).toMatchObject([{ userId: a.id }])
    await read(undo(a, b))
    await read(undo(a, b))
    expect(await blocked(a)).toEqual([])
    await read(invite(a, b), 403)
    await read(invite(b, a), 403)
    await read(a.request('/channels/dm', 'POST', { userId: b.id }), 403)
    await read(a.request('/channels/' + dm.id + '/messages', 'POST', { content: 'denied' }), 403)
    expect(await read(a.request('/friends'))).toEqual([])
    await read(undo(b, a))
    expect(await read(b.request('/friends'))).toEqual([])
    const [attempt, restriction] = await Promise.all([invite(b, a), block(a, b)])
    expect([201, 403]).toContain(attempt.status)
    expect(restriction.status).toBe(200)
    expect(await read(a.request('/friends/pending'))).toEqual([])
    expect(await read(b.request('/friends/sent'))).toEqual([])
    await read(undo(a, b))
    const again = await read(invite(a, b), 201)
    expect(again.id).not.toBe(request.id)
  })
})
