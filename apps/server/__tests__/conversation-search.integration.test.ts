import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { serve } from '@hono/node-server'
import { ShadowClient } from '@shadowob/sdk'
import { inArray } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../src/bootstrap/application'
import { db } from '../src/db'
import { users, inviteCodes } from '../src/db/schema'
import { businessFixture } from './fixtures/business'

describe.runIf(process.env.DATABASE_URL)('Conversation visibility, search and pins', () => {
  const { account, container } = businessFixture()
  type User = Awaited<ReturnType<typeof account>>
  let publisher: User, reader: User
  let channel: string, team: string, secret: string, other: string
  const request = async (call: Promise<Response>, status = 200) => {
    const response = await call
    const value = await response.json()
    expect(response.status, JSON.stringify(value).slice(0, 120)).toBe(status)
    return value
  }
  const send = (user: User, id: string, content: string) =>
    request(user.request('/channels/' + id + '/messages', 'POST', { content }), 201)
  const posts = (id: string) => '/channels/' + id + '/pins'
  beforeAll(async () => {
    ;[publisher, reader] = await Promise.all([account(), account()])
    const create = () =>
      request(publisher.request('/servers', 'POST', { name: 'Catalog ' + randomUUID() }), 201)
    const space = await create()
    team = space.id
    other = (await create()).id
    const base = '/servers/' + team
    await request(reader.request(base + '/join', 'POST', { inviteCode: space.inviteCode }))
    channel = (await request(publisher.request(base + '/channels')))[0].id
    secret = (
      await request(
        publisher.request(base + '/channels', 'POST', { name: 'Private', isPrivate: true }),
        201,
      )
    ).id
  })
  afterAll(async () => {
    if (reader) await db.delete(users).where(inArray(users.id, [publisher.id, reader.id]))
  })

  it('filters before pagination and rechecks a pin against the message and membership', async () => {
    const marker = randomUUID()
    const search = '/search/messages?q=' + marker
    const one = await send(publisher, channel, marker + ' one')
    const two = await send(reader, channel, marker + ' two')
    const hidden = await send(publisher, secret, marker + ' hidden')
    const mutations = posts(channel) + '/' + one.id
    const pinned = await request(reader.request(mutations, 'PUT', {}))
    expect(pinned).toMatchObject({ id: one.id, isPinned: true })
    expect((await request(reader.request(mutations, 'PUT', {}))).updatedAt).toBe(pinned.updatedAt)
    await request(reader.request(posts(channel) + '/' + hidden.id, 'PUT', {}), 404)
    await request(reader.request(posts(secret) + '/' + hidden.id, 'PUT', {}), 403)
    await request(reader.request(posts(secret)), 403)
    const page1 = await request(reader.request(search + '&limit=1'))
    expect(page1.nextOffset).toBe(1)
    expect(page1.messages).toMatchObject([{ id: two.id }])
    const page2 = await request(reader.request(search + '&limit=1&offset=1'))
    expect(page2).toMatchObject({ messages: [{ id: one.id, isPinned: true }], nextOffset: null })
    expect((await request(publisher.request(search + '&serverId=' + team))).messages).toHaveLength(
      3,
    )
    expect(
      (await request(reader.request(search + '&authorId=' + publisher.id))).messages,
    ).toHaveLength(1)
    expect((await request(reader.request(search + '&hasAttachment=true'))).messages).toHaveLength(0)
    await request(publisher.request(search + '&serverId=' + other + '&channelId=' + channel), 400)
    for (const bad of [
      '&limit=0',
      '&offset=-1',
      '&hasAttachment=1',
      '&hasAttachments=true',
      '&query=' + marker,
      '&limit=101',
      '&offset=100000000',
      '&from=' + publisher.id,
      '&channelId=invalid',
    ])
      await request(reader.request(search + bad), 400)
    await request(reader.request('/search/messages?query=' + marker), 400)
    await request(reader.request(search + '&channelId=' + secret), 403)
    expect((await request(reader.request(posts(channel)))).messages).toMatchObject([{ id: one.id }])
    expect(await request(reader.request(mutations, 'DELETE'))).toMatchObject({ isPinned: false })
    await request(publisher.request('/servers/' + team + '/members/' + reader.id, 'DELETE'))
    await request(reader.request(mutations, 'PUT', {}), 403)
    expect((await request(reader.request(search))).messages).toEqual([])
    expect(
      await container.resolve('messageDao').setPinned(channel, one.id, reader.id, true),
    ).toBeUndefined()
  })
  it('immediately excludes both sides of a blocked direct chat', async () => {
    const invitation = await request(
      publisher.request('/friends/request', 'POST', { userId: reader.id }),
      201,
    )
    await request(reader.request('/friends/' + invitation.id + '/accept', 'POST', {}))
    const dm = await request(reader.request('/channels/dm', 'POST', { userId: publisher.id }), 201)
    const key = randomUUID()
    const message = await send(publisher, dm.id, key)
    const search = '/search/messages?q=' + key
    expect((await request(reader.request(search))).messages).toHaveLength(1)
    await request(reader.request('/friends/blocked/' + publisher.id, 'PUT', {}))
    for (const user of [reader, publisher]) {
      expect((await request(user.request(search))).messages).toEqual([])
      await request(user.request(posts(dm.id) + '/' + message.id, 'PUT', {}), 403)
    }
  })
  it.runIf(process.env.SHADOW_TEST_PYTHON === '1')(
    'shares channel pins, search and invitation codes over HTTP with both SDKs',
    async () => {
      const http = serve({ hostname: '127.0.0.1', port: 0, fetch: createApp(container).fetch })
      try {
        if (!http.listening) await once(http, 'listening')
        const address = http.address()
        if (!address || typeof address === 'string') throw Error('No TCP port')
        const origin = 'http://127.0.0.1:' + address.port
        const row = await container.resolve('userDao').findById(publisher.id)
        const { accessToken } = await container
          .resolve('accountCredentials')
          .createSessionTokens(row!)
        const client = new ShadowClient(origin, accessToken)
        const marker = randomUUID()
        const message = await client.sendMessage(channel, marker)
        await expect(client.createInvites(1)).rejects.toMatchObject({
          status: 403,
          code: 'INVITE_REQUIRED',
        })
        const code = randomUUID().replaceAll('-', '').toUpperCase()
        await db.insert(inviteCodes).values({ code, createdBy: reader.id })
        expect(await client.redeemInviteCode(code)).toMatchObject({
          isMember: true,
          source: 'invite',
        })
        const [invitation] = await client.createInvites(1)
        const cwd = resolve(import.meta.dirname, '../../../packages/sdk-python')
        const output = await new Promise<string>((done, reject) => {
          const child = execFile(
            'python3',
            ['-B', 'tests/messaging_loopback.py'],
            {
              cwd,
              timeout: 15000,
              env: {
                PATH: process.env.PATH,
                HOME: process.env.HOME,
                NO_PROXY: '*',
                PYTHONPATH: cwd,
              },
            },
            (err, stdout, stderr) => (err ? reject(new Error(stderr.slice(-800))) : done(stdout)),
          )
          child.stdin!.end(
            JSON.stringify({
              origin,
              token: accessToken,
              channel,
              message: message.id,
              marker,
              invite: invitation!.id,
            }),
          )
        })
        const id = JSON.parse(output).id
        expect((await client.getPinnedMessages(channel)).messages.map((m) => m.id)).toEqual([id])
        expect(await client.unpinMessage(channel, id)).toMatchObject({ id, isPinned: false })
        expect(
          (await client.searchMessages({ channelId: channel, q: marker })).messages.map(
            (m) => m.id,
          ),
        ).toEqual([id, message.id])
        expect((await client.listInvites()).some((i) => i.id === invitation!.id)).toBe(false)
      } finally {
        await new Promise<void>((done) => http.close(() => done()))
      }
    },
  )
})
