import { randomUUID } from 'node:crypto'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '../src/db'
import { messages, messageSubmissions, users } from '../src/db/schema'
import { businessFixture } from './fixtures/business'

describe.runIf(process.env.DATABASE_URL)('First-party message retries', () => {
  const { account, container, io } = businessFixture()
  type Person = Awaited<ReturnType<typeof account>>
  let author: Person, peer: Person, other: Person
  let channel: string, second: string
  const check = async (request: Promise<Response>, status = 201) => {
    const response = await request
    const data = await response.json()
    expect(response.status, data.code).toBe(status)
    return data
  }
  const send = (body: unknown, who = author, room = channel) =>
    who.request('/channels/' + room + '/messages', 'POST', body)
  const connect = async (person: Person) => {
    const request = await check(author.request('/friends/request', 'POST', { userId: person.id }))
    await check(person.request('/friends/' + request.id + '/accept', 'POST', {}), 200)
    const room = await check(author.request('/channels/dm', 'POST', { userId: person.id }))
    return { id: room.id }
  }
  beforeAll(async () => {
    ;[author, peer, other] = await Promise.all([account(), account(), account()])
    const first = await connect(peer)
    channel = first.id
    second = (await connect(other)).id
  })
  afterAll(async () => {
    vi.restoreAllMocks()
    if (other) await db.delete(users).where(inArray(users.id, [author.id, peer.id, other.id]))
  })

  it('commits one row and one notification, emits and meters only the first accepted delivery', async () => {
    const body = { clientId: randomUUID(), content: 'Send once ' + randomUUID() }
    const target = vi.spyOn(io, 'to')
    const usage = vi.spyOn(container.resolve('rentalService'), 'recordRentalMessage')
    const result = await Promise.all(Array.from({ length: 10 }, () => check(send(body))))
    expect(new Set(result.map((x) => x.id)).size).toBe(1)
    expect(target.mock.calls.filter(([room]) => room === 'channel:' + channel)).toHaveLength(1)
    expect(usage).toHaveBeenCalledTimes(1)
    expect(usage).toHaveBeenCalledWith(author.id, peer.id, expect.anything())
    usage.mockRestore()
    target.mockRestore()
    const [sent] = result
    expect(
      await db
        .select()
        .from(messages)
        .where(and(eq(messages.content, body.content), eq(messages.authorId, author.id))),
    ).toHaveLength(1)
    const inbox = await db.execute(
      sql`SELECT 1 FROM notification_entries WHERE recipient_id=${peer.id} AND resource_id=${sent.id} AND kind='dm.message'`,
    )
    expect(inbox).toHaveLength(1)
    await check(send({ ...body, clientId: 'bad' }), 400)
    await check(send({ content: 'no\0nul' }), 400)
    await check(send({ ...body, content: 'changed' }), 409)
    await check(send(body, author, second), 409)
    expect((await check(send(body, peer))).id).not.toBe(sent.id)
    const path = '/messages/' + sent.id
    await check(peer.request(path, 'PATCH', { content: 'no' }), 403)
    await check(peer.request(path, 'DELETE'), 403)
    await check(other.request(path, 'DELETE'), 403)
    await check(author.request(path, 'PATCH', { content: 'updated' }), 200)
    expect(await check(send(body))).toMatchObject({
      id: sent.id,
      isEdited: true,
      content: 'updated',
    })
    await check(author.request(path, 'DELETE', { authorId: peer.id }), 400)
    await check(author.request(path, 'DELETE'), 200)
    expect(await check(send(body), 409)).toEqual({ code: 'MESSAGE_REMOVED' })
    await check(peer.request(path), 404)
  })

  it('keys a thread reply by its actual target, rolls back a bad reference and rechecks a blocked conversation', async () => {
    const parent = await check(send({ content: 'Parent' }))
    const thread = await check(
      author.request('/channels/' + channel + '/threads', 'POST', {
        name: 'Discuss',
        parentMessageId: parent.id,
      }),
    )
    const reply = { clientId: randomUUID(), content: 'one reply', replyToId: parent.id }
    const path = '/threads/' + thread.id + '/messages'
    const post = () => author.request(path, 'POST', reply)
    const [first, secondReply] = await Promise.all([check(post()), check(post())])
    expect(first.id).toBe(secondReply.id)
    expect(first.threadId).toBe(thread.id)
    await check(send(reply), 409)
    expect(await db.select().from(messages).where(eq(messages.threadId, thread.id))).toHaveLength(1)
    const command = { content: 'after correction', clientId: randomUUID() }
    await check(send({ ...command, replyToId: randomUUID() }), 404)
    expect(
      await db
        .select()
        .from(messageSubmissions)
        .where(eq(messageSubmissions.clientId, command.clientId)),
    ).toHaveLength(0)
    await check(send(command))
    await check(peer.request('/friends/blocked/' + author.id, 'PUT', {}), 200)
    await check(post(), 403)
    await check(send(command), 403)
    await check(author.request('/messages/' + first.id, 'PATCH', { content: 'after block' }), 403)
  })
})
