import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { and, eq, inArray } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { Server } from 'socket.io'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { startRealtime } from '../src/bootstrap/realtime'
import { createAppContainer } from '../src/bootstrap/services'
import { db } from '../src/db'
import * as schema from '../src/db/schema'
import { accountSite } from '../src/middleware/platform-account'
import { businessFixture } from './fixtures/business'

const { channels, channelMembers, members, messages, servers, users } = schema
const wait = (test: () => void) => vi.waitFor(test, { interval: 10, timeout: 3500 })
describe.runIf(process.env.DATABASE_URL)('Scoped conversation signals across account nodes', () => {
  const { account } = businessFixture()
  type Person = Awaited<ReturnType<typeof account>>
  let owner: Person, peer: Person, other: Person
  const team = randomUUID(),
    first = randomUUID(),
    privateRoom = randomUUID(),
    project = randomUUID()
  const http = createServer()
  const io = new Server(http, { serveClient: false })
  const sockets: WebSocket[] = []
  let read: ReturnType<typeof postgres>, origin: string, stop: () => Promise<void>
  beforeAll(async () => {
    ;[owner, peer, other] = await Promise.all([account(), account(), account()])
    await db.insert(servers).values({
      id: team,
      name: 'Signals',
      inviteCode: randomUUID().slice(0, 8),
      ownerId: owner.id,
    })
    await db.insert(members).values([
      { userId: owner.id, serverId: team, role: 'owner' },
      { userId: peer.id, serverId: team },
    ])
    await db.insert(channels).values([
      { id: first, serverId: team, name: 'General' },
      { id: privateRoom, serverId: team, name: 'Restricted', isPrivate: true },
      {
        id: project,
        name: 'general',
        kind: 'project',
        isPrivate: true,
        projectKey: randomUUID(),
        projectChannelKey: 'general',
      },
    ])
    http.listen(0, '127.0.0.1')
    await once(http, 'listening')
    const address = http.address()
    if (!address || typeof address === 'string') throw Error('No listener')
    origin = 'http://127.0.0.1:' + address.port
    const site = accountSite(origin)!
    read = postgres(process.env.DATABASE_URL!, { max: 3 })
    const container = createAppContainer(drizzle(read, { schema }), io)
    stop = await startRealtime(io, container, new Map([[site.host, site]]))
  })
  afterAll(async () => {
    for (const socket of sockets) socket.terminate()
    if (stop) await stop()
    await io.close()
    if (read) await read.end({ timeout: 3 })
    if (other) {
      await db.delete(channels).where(eq(channels.id, project))
      await db.delete(servers).where(eq(servers.id, team))
      await db.delete(users).where(inArray(users.id, [peer.id, owner.id, other.id]))
    }
  })
  async function connect(user: Person, auth: object = {}) {
    const socket = new WebSocket(
      origin.replace('http:', 'ws:') + '/socket.io/?EIO=4&transport=websocket',
      { origin, headers: { cookie: user.cookie } },
    )
    sockets.push(socket)
    const events: unknown[] = []
    const replies = new Map<number, boolean>()
    let connected: boolean | undefined,
      seq = 0
    socket.on('message', (raw) => {
      const frame = raw.toString()
      if (frame.startsWith('0')) socket.send('40' + JSON.stringify(auth))
      else if (frame === '2') socket.send('3')
      else if (frame.startsWith('40')) connected = true
      else if (frame.startsWith('44')) connected = false
      else if (frame.startsWith('42')) {
        const event = JSON.parse(frame.slice(2))
        if (event[0] === 'conversation:changed') events.push(event)
      } else if (frame.startsWith('43')) {
        const pos = frame.indexOf('[')
        replies.set(Number(frame.slice(2, pos)), JSON.parse(frame.slice(pos))[0].ok)
      }
    })
    await wait(() => expect(connected).not.toBeUndefined())
    return {
      socket,
      events,
      connected,
      watch: async (channelId: string, active = true) => {
        const id = ++seq
        socket.send('42' + id + JSON.stringify(['conversation:watch', { channelId, active }]))
        await wait(() => expect(replies.has(id)).toBe(true))
        return replies.get(id)
      },
    }
  }
  async function publish(channelId: string) {
    const response = await owner.request('/channels/' + channelId + '/messages', 'POST', {
      content: 'Must stay out of the event',
    })
    expect(response.status).toBe(201)
    return (await response.json()).id
  }
  it('prevents mixed authentication and rejects cross-scope and malformed watches without implicitly joining', async () => {
    const memberships = () =>
      db
        .select()
        .from(channelMembers)
        .where(eq(channelMembers.userId, peer.id))
        .orderBy(channelMembers.channelId)
    const before = await memberships()
    expect(before.some((m) => [first, project, privateRoom].includes(m.channelId))).toBe(false)
    const mixed = await connect(peer, { token: 'other-authority' })
    expect(mixed.connected).toBe(false)
    const stranger = await connect(other),
      reader = await connect(peer)
    expect(await stranger.watch(first)).toBe(false)
    expect(await reader.watch('invalid')).toBe(false)
    expect(await reader.watch(project)).toBe(false)
    expect(await reader.watch(privateRoom)).toBe(false)
    expect(await reader.watch(first)).toBe(true)
    expect(await memberships()).toEqual(before)
    expect(await reader.watch(first, false)).toBe(true)
    reader.socket.close()
    stranger.socket.close()
  })
  it('sends read-position hints only to the reader across gateways and no hint for duplicate acknowledgements', async () => {
    const writer = await connect(owner),
      reader = await connect(peer),
      another = await connect(peer)
    for (const client of [writer, reader, another]) expect(await client.watch(first)).toBe(true)
    const id = await publish(first)
    for (const client of [reader, another, writer])
      await wait(() => expect(client.events).toHaveLength(1))
    const mark = () => peer.request('/channels/' + first + '/read', 'POST', { messageId: id })
    expect((await mark()).status).toBe(200)
    for (const client of [reader, another]) await wait(() => expect(client.events).toHaveLength(2))
    expect((await mark()).status).toBe(200)
    await publish(first)
    await wait(() => expect(writer.events).toHaveLength(2))
    for (const client of [reader, another]) {
      await wait(() => expect(client.events).toHaveLength(3))
      expect(client.events[1]).toEqual(['conversation:changed', { channelId: first }])
    }
    for (const client of [writer, reader, another]) client.socket.close()
  })

  it('signals committed messages, reactions and threads, respects unsubscribe and rechecks the live session', async () => {
    const writer = await connect(owner),
      reader = await connect(peer)
    expect(await reader.watch(first)).toBe(true)
    expect(await writer.watch(first)).toBe(true)
    await expect(
      db.transaction(async (tx) => {
        await tx
          .insert(messages)
          .values({ channelId: first, authorId: owner.id, content: 'rollback' })
        throw Error('rollback')
      }),
    ).rejects.toThrow('rollback')
    const id = await publish(first)
    await wait(() => expect(writer.events).toHaveLength(1))
    await wait(() =>
      expect(reader.events).toEqual([['conversation:changed', { channelId: first }]]),
    )
    expect(
      (await owner.request('/messages/' + id + '/reactions', 'POST', { emoji: '🔔' })).status,
    ).toBe(201)
    await wait(() => expect(reader.events).toHaveLength(2))
    expect(
      (
        await owner.request('/channels/' + first + '/threads', 'POST', {
          name: 'Discussion',
          parentMessageId: id,
        })
      ).status,
    ).toBe(201)
    await wait(() => expect(reader.events).toHaveLength(3))
    expect(await reader.watch(first, false)).toBe(true)
    await publish(first)
    await wait(() => expect(writer.events).toHaveLength(4))
    expect(reader.events).toHaveLength(3)
    expect(await reader.watch(first)).toBe(true)
    await db.delete(members).where(and(eq(members.serverId, team), eq(members.userId, peer.id)))
    await publish(first)
    await wait(() => expect(writer.events).toHaveLength(5))
    expect(await reader.watch(first)).toBe(false)
    expect(reader.events).toHaveLength(3)
    await db.insert(members).values({ serverId: team, userId: peer.id })
    reader.socket.close()
    writer.socket.close()
  })
  it('honors block state and session revocation committed on another API process', async () => {
    const invitation = await owner.request('/friends/request', 'POST', { userId: other.id })
    const { id: friendId } = await invitation.json()
    expect((await other.request('/friends/' + friendId + '/accept', 'POST', {})).ok).toBe(true)
    const { id: direct } = await (
      await owner.request('/channels/dm', 'POST', { userId: other.id })
    ).json()
    const remote = await connect(other)
    expect(await remote.watch(direct)).toBe(true)
    const message = await publish(direct)
    await wait(() => expect(remote.events).toHaveLength(1))
    expect((await owner.request('/friends/blocked/' + other.id, 'PUT', {})).status).toBe(200)
    await db.update(messages).set({ content: 'after block' }).where(eq(messages.id, message))
    expect(await remote.watch(direct)).toBe(false)
    expect(remote.events).toHaveLength(1)
    const reader = await connect(peer),
      writer = await connect(owner)
    expect(await reader.watch(first)).toBe(true)
    expect(await writer.watch(first)).toBe(true)
    expect((await peer.request('/api/auth/sign-out', 'POST', {})).status).toBe(200)
    await publish(first)
    await wait(() => expect(writer.events).toHaveLength(1))
    expect(reader.events).toHaveLength(0)
    reader.socket.send('42["conversation:watch",{"channelId":"' + first + '","active":true}]')
    await wait(() => expect(reader.socket.readyState).toBe(WebSocket.CLOSED))
  })
})
