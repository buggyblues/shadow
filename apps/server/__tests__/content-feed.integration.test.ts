import { randomUUID } from 'node:crypto'
import { eq, inArray } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { db } from '../src/db'
import { contentFeedItems, users } from '../src/db/schema'
import { businessFixture } from './fixtures/business'
import { messageBucket } from './fixtures/message-bucket'

describe.runIf(process.env.DATABASE_URL)('Space content projections and subscription rules', () => {
  const { account, container } = businessFixture()
  type Actor = Awaited<ReturnType<typeof account>>
  let owner: Actor, reader: Actor, other: Actor
  const bots: string[] = []
  let cleanup: (() => Promise<void>) | undefined
  async function json(req: Promise<Response>, code = 200) {
    const response = await req
    const data = await response.json()
    expect(response.status, JSON.stringify(data).slice(0, 160)).toBe(code)
    return data
  }
  beforeAll(async () => {
    ;[owner, reader, other] = await Promise.all([account(), account(), account()])
    if (process.env.SHADOW_TEST_OBJECT_STORE === '1') cleanup = await messageBucket()
  })
  afterAll(async () => {
    await cleanup?.()
    if (owner)
      await db.delete(users).where(inArray(users.id, [owner.id, reader.id, other.id, ...bots]))
  })
  const send = async (channelId: string, content: string, late = false) => {
    const path = '/channels/' + channelId + '/messages'
    if (cleanup && !late) {
      const form = new FormData()
      form.set('message', JSON.stringify({ clientId: randomUUID(), content }))
      form.set('file', new File(['one'], 'news.txt', { type: 'application/octet-stream' }))
      return json(owner.request(path + '/attachments', 'POST', form), 201)
    }
    const message = await json(owner.request(path, 'POST', { content }), 201)
    await container.resolve('messageService').createAttachmentForMessage(message.id, channelId, {
      filename: 'news.txt',
      url: '/shadow/uploads/' + randomUUID(),
      size: 3,
      contentType: 'text/plain',
    })
    return message
  }
  it('keeps current data, read state, permissions and subscriptions on one live projection', async () => {
    const team = await json(
      owner.request('/servers', 'POST', { name: 'Articles', isPublic: true }),
      201,
    )
    const root = '/servers/' + team.id
    await json(reader.request(root + '/join-requests', 'POST', {}))
    const room = await json(owner.request(root + '/channels', 'POST', { name: 'Articles' }), 201)
    const path = '/channels/' + room.id + '/content-subscription'
    const feed = '/content-feed?channelId=' + room.id
    const list = (user = reader, params = '') =>
      json(user.request(feed + params)).then((page) => page.items)
    const prefs = '/content-subscriptions/defaults'
    expect((await json(reader.request(prefs))).isDefault).toBe(true)
    expect((await json(reader.request(prefs, 'PATCH', { includeKinds: ['file'] }))).isDefault).toBe(
      false,
    )
    const defaultSub = await json(reader.request(path))
    expect(defaultSub.id).toBe('default:' + room.id)
    const subPath = '/content-subscriptions/'
    const sub = await json(reader.request(subPath + defaultSub.id, 'PATCH', { digestMode: 'none' }))
    expect(sub.isDefault).toBe(false)
    await json(other.request(subPath + sub.id, 'PATCH', { digestMode: 'daily' }), 404)
    const message = await send(room.id, 'First')
    const [item] = await list()
    expect(item).toMatchObject({
      messageId: message.id,
      readState: 'unread',
      summary: 'First',
      title: 'news.txt',
    })
    expect(await list(other)).toEqual([])
    const event = '/content-feed/' + item.id + '/events'
    await json(other.request(event, 'POST', { state: 'saved' }), 404)
    await json(reader.request(event, 'POST', { state: 'saved', lastPosition: { line: 2 } }))
    await json(owner.request('/messages/' + message.id, 'PATCH', { content: 'Edited' }))
    expect(await list()).toMatchObject([
      { id: item.id, summary: 'Edited', readState: 'saved', event: { lastPosition: { line: 2 } } },
    ])
    const next = await send(room.id, 'Second', true)
    const page = await json(reader.request(feed + '&limit=1'))
    expect(page.items[0].messageId).toBe(next.id)
    expect((await list(reader, '&limit=1&cursor=' + page.nextCursor))[0].id).toBe(item.id)
    await json(reader.request(feed + '&cursor=invalid'), 400)
    await json(reader.request(feed + '&kinds=bad'), 400)
    expect(await list(reader, '&unreadOnly=true')).toHaveLength(1)
    await json(reader.request('/content-feed/read-scope', 'POST', { channelId: room.id }))
    expect(await list(reader, '&unreadOnly=true')).toEqual([])
    await json(reader.request(subPath + sub.id, 'DELETE'))
    expect(await list()).toEqual([])
    await json(reader.request(path, 'POST', {}), 201)
    expect(await list()).toHaveLength(2)
    expect(await json(reader.request('/content-subscriptions?serverId=' + team.id))).toContainEqual(
      expect.objectContaining({ id: sub.id }),
    )
    await json(owner.request(root + '/members/' + reader.id, 'DELETE'))
    expect(await list()).toEqual([])
    expect(await json(reader.request('/content-subscriptions?serverId=' + team.id))).toEqual([])
    await json(reader.request(subPath + sub.id, 'PATCH', { digestMode: 'daily' }), 404)
    await json(reader.request(subPath + sub.id, 'DELETE'), 404)
    await json(reader.request(event, 'POST', { state: 'opened' }), 404)
    const agent = await json(
      owner.request('/bots', 'POST', {
        name: 'Feed reader',
        username: 'read_' + randomUUID().slice(0, 10),
        allowedServerIds: [team.id],
      }),
      201,
    )
    bots.push(agent.userId)
    await json(owner.request(root + '/bots', 'POST', { botIds: [agent.id] }))
    const index = container.resolve('contentFeedService')
    const botAccess = async (allowed: boolean) => {
      const input = { userId: agent.userId, channelId: room.id, serverId: team.id }
      expect((await index.listFeed(input)).items).toHaveLength(allowed ? 2 : 0)
      expect((await index.listSubscriptions(input)).some((s) => s.channelId === room.id)).toBe(
        allowed,
      )
    }
    await botAccess(false)
    const members = '/channels/' + room.id + '/members'
    await json(owner.request(members, 'POST', { userId: agent.userId }))
    await botAccess(true)
    await json(owner.request(members + '/' + agent.userId, 'DELETE'))
    await botAccess(false)
    await Promise.all([
      json(owner.request(root, 'DELETE')),
      ...Array.from({ length: 6 }, () => index.indexMessage(next.id)),
    ])
    expect(
      await db.select().from(contentFeedItems).where(eq(contentFeedItems.serverId, team.id)),
    ).toEqual([])
  })
})
