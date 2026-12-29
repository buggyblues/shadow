import { randomUUID } from 'node:crypto'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '../src/db'
import {
  channelMembers,
  channels,
  conversationReads,
  members,
  messages,
  servers,
  threads,
  users,
  userSessions,
} from '../src/db/schema'
import { businessFixture } from './fixtures/business'

describe.runIf(process.env.DATABASE_URL)('Private, monotonic conversation read state', () => {
  const { account } = businessFixture()
  type Person = Awaited<ReturnType<typeof account>>
  let owner: Person, peer: Person, stranger: Person
  const team = randomUUID(),
    feed = randomUUID(),
    other = randomUUID(),
    hidden = randomUUID(),
    busy = randomUUID(),
    discussion = randomUUID()
  const [third, first, second] = [randomUUID(), randomUUID(), randomUUID()].sort() as [
    string,
    string,
    string,
  ]
  const reply = randomUUID(),
    own = randomUUID(),
    foreign = randomUUID()
  const path = (room: string) => '/channels/' + room
  const state = (room = feed, threadId?: string, who = peer) =>
    who.request(path(room) + '/read-state' + (threadId ? '?threadId=' + threadId : ''))
  const mark = (messageId: string, room = feed, threadId?: string, who = peer) =>
    who.request(path(room) + '/read', 'POST', { messageId, threadId })
  const read = async (response: Promise<Response>) => {
    const reply = await response
    const payload = await reply.json()
    expect(reply.status, payload.code).toBe(200)
    return payload
  }

  beforeAll(async () => {
    ;[owner, peer, stranger] = await Promise.all([account(), account(), account()])
    await db.insert(servers).values({
      id: team,
      ownerId: owner.id,
      name: 'Conversation',
      inviteCode: randomUUID().slice(0, 8),
    })
    await db.insert(members).values([
      { userId: owner.id, serverId: team, role: 'owner' },
      { userId: peer.id, serverId: team },
    ])
    await db.insert(channels).values(
      [feed, other, hidden, busy].map((id) => ({
        id,
        serverId: team,
        name: 'Messages',
        isPrivate: id === hidden,
      })),
    )
    await db.insert(messages).values(
      [first, second, third, own, foreign].map((id, i) => ({
        id,
        channelId: id === foreign ? other : feed,
        authorId: id === own ? peer.id : owner.id,
        content: 'Text',
        createdAt: sql`'2026-01-01T10:00:00Z'::timestamptz + ${i < 2 ? 1 : i}::integer * interval '1 microsecond'`,
      })),
    )
    await db.insert(threads).values({
      id: discussion,
      channelId: feed,
      creatorId: owner.id,
      parentMessageId: first,
      name: 'Separate replies',
    })
    await db.insert(messages).values({
      id: reply,
      threadId: discussion,
      channelId: feed,
      content: 'Reply',
      authorId: owner.id,
    })
  })
  afterAll(async () => {
    await db.delete(servers).where(eq(servers.id, team))
    if (stranger) await db.delete(users).where(inArray(users.id, [owner.id, peer.id, stranger.id]))
  })

  it('keeps thread, channel and account positions separate and never joins a reader', async () => {
    expect(await read(state())).toMatchObject({
      firstUnreadId: first,
      latestMessageId: own,
      unreadCount: 3,
      throughMessageId: null,
      readAt: null,
      hasMoreUnread: false,
    })
    expect(await read(state(feed, undefined, owner))).toMatchObject({
      unreadCount: 1,
      firstUnreadId: own,
    })
    expect(await read(state(feed, discussion))).toMatchObject({
      unreadCount: 1,
      latestMessageId: reply,
    })
    for (const request of [
      mark(foreign),
      mark(reply),
      mark(second, feed, discussion),
      state(other, discussion),
      state(hidden),
      state(feed, undefined, stranger),
      mark(second, feed, undefined, stranger),
    ])
      expect((await request).status).toBe(404)
    expect(await read(mark(reply, feed, discussion))).toMatchObject({
      unreadCount: 0,
      throughMessageId: reply,
    })
    expect((await read(state())).unreadCount).toBe(3)
    const memberships = await db
      .select()
      .from(channelMembers)
      .where(eq(channelMembers.channelId, feed))
    expect(memberships).toHaveLength(0)
  })

  it('handles ties, sub-millisecond order, deletion and stale devices without moving backwards', async () => {
    expect(await read(mark(first))).toMatchObject({
      throughMessageId: first,
      unreadCount: 2,
      firstUnreadId: second,
    })
    await Promise.all([read(mark(second)), read(mark(third)), read(mark(first))])
    const seen = await read(state())
    expect(seen).toMatchObject({ unreadCount: 0, throughMessageId: third, firstUnreadId: null })
    expect(await read(mark(second))).toEqual(seen)
    await db.delete(messages).where(eq(messages.id, third))
    expect(await read(state())).toEqual(seen)
    expect((await mark(third)).status).toBe(404)
    expect((await read(state(feed, undefined, owner))).unreadCount).toBe(1)
  })

  it('bounds work per unread count while exposing the first pending message', async () => {
    await db.execute(sql`INSERT INTO messages(channel_id,author_id,content,created_at)
      SELECT ${busy}::uuid,${owner.id}::uuid,'batch',now()+n*interval '1 microsecond'
      FROM generate_series(1,1001) n`)
    const before = await read(state(busy))
    expect(before).toMatchObject({ unreadCount: 1000, hasMoreUnread: true })
    expect(await read(mark(before.firstUnreadId, busy))).toMatchObject({
      unreadCount: 1000,
      hasMoreUnread: false,
    })
    expect((await read(mark(before.latestMessageId, busy))).unreadCount).toBe(0)
  })

  it('rolls back a blocked receipt if the device is revoked while waiting for its message', async () => {
    let response: Promise<Response> | undefined
    await db.transaction(async (tx) => {
      await tx
        .select({ id: messages.id })
        .from(messages)
        .where(eq(messages.id, foreign))
        .for('update')
      response = mark(foreign, other)
      await vi.waitFor(
        async () => {
          const [row] = await db.execute(sql`SELECT 1 FROM pg_stat_activity
          WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%INSERT INTO conversation_reads%'`)
          expect(row).toBeTruthy()
        },
        { timeout: 5000 },
      )
      await db
        .update(userSessions)
        .set({ revokedAt: new Date() })
        .where(eq(userSessions.userId, peer.id))
    })
    expect((await response!).status).toBe(404)
    expect((await state(other)).status).toBe(401)
    expect(
      await db
        .select()
        .from(conversationReads)
        .where(and(eq(conversationReads.userId, peer.id), eq(conversationReads.channelId, other))),
    ).toEqual([])
  })
})
