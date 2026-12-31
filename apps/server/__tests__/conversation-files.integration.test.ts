import { workspaceClient, objectKey } from '../src/lib/workspace-objects'
import { createHash, randomUUID } from 'node:crypto'
import { eq, inArray } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '../src/db'
import {
  attachments,
  messages,
  users,
  servers,
  channels,
  members,
  channelMembers,
} from '../src/db/schema'
import { messageBucket } from './fixtures/message-bucket'
import { usage } from '../src/modules/storage/services/workspace-quota.service'
import { businessFixture } from './fixtures/business'

describe.runIf(process.env.DATABASE_URL && process.env.SHADOW_TEST_OBJECT_STORE === '1')(
  'Private conversation files',
  () => {
    const { account } = businessFixture()
    let dropBucket: (() => Promise<void>) | undefined
    type User = Awaited<ReturnType<typeof account>>
    let author: User, peer: User, other: User
    let channel: string, second: string
    const check = async (promise: Promise<Response>, status = 201) => {
      const response = await promise
      const body = await response.json()
      expect(response.status, body.code).toBe(status)
      return body
    }
    const connect = async (user: User) => {
      const request = await check(author.request('/friends/request', 'POST', { userId: user.id }))
      await check(user.request('/friends/' + request.id + '/accept', 'POST', {}), 200)
      const room = await check(author.request('/channels/dm', 'POST', { userId: user.id }))
      return { id: room.id }
    }
    const upload = (
      metadata: unknown,
      data = new Uint8Array([0, 255, 1, 2]),
      name = '电影 shot.bin',
    ) => {
      const form = new FormData()
      form.set('message', JSON.stringify(metadata))
      form.set('file', new File([data], name, { type: 'application/octet-stream' }))
      return form
    }
    const path = (id: string) => '/channels/' + id + '/messages'
    const post = (form: FormData, room = channel, user = author) =>
      user.request(path(room) + '/attachments', 'POST', form)
    const link = (room: string, id: string, file: string) =>
      path(room) + '/' + id + '/attachments/' + file
    beforeAll(async () => {
      dropBucket = await messageBucket()
      vi.stubEnv('SHADOW_WORKSPACE_QUOTA_BYTES', '4')
      ;[author, peer, other] = await Promise.all([account(), account(), account()])
      const a = await connect(peer)
      channel = a.id
      second = (await connect(other)).id
    })
    afterAll(async () => {
      vi.unstubAllEnvs()
      if (other) await db.delete(users).where(inArray(users.id, [author.id, peer.id, other.id]))
      await dropBucket?.()
    })

    it('rejects foreign metadata, empty or extra fields, cross-origin posts and unknown rooms', async () => {
      const input = { clientId: randomUUID() }
      await check(author.request(path(channel) + '/attachments', 'POST', input), 415)
      await check(
        author.request(path(channel) + '/attachments', 'POST', upload(input), {
          origin: 'https://unrelated.example',
        }),
        403,
      )
      await check(post(upload({ ...input, url: 'https://unrelated.example/file' })), 400)
      await check(post(upload({ ...input, ownerId: author.id })), 400)
      await check(post(upload({})), 400)
      await check(post(upload(input, new Uint8Array())), 400)
      await check(post(upload(input, undefined, '..')), 400)
      await check(post(upload(input), channel, other), 404)
      const duplicate = upload(input)
      duplicate.append('message', JSON.stringify(input))
      await check(post(duplicate), 400)
      expect(await usage(db, author.id)).toMatchObject({ bytes: 0, versions: 0 })
    })

    it('commits the object, attachment and notification once, deduplicates quota and gates every byte by its current conversation', async () => {
      const input = { clientId: randomUUID(), content: 'note with file' }
      const [a, b] = await Promise.all([check(post(upload(input))), check(post(upload(input)))])
      expect(a.id).toBe(b.id)
      expect(a.attachments).toHaveLength(1)
      expect(a.attachments).toEqual(b.attachments)
      const file = a.attachments[0]
      expect(file).toMatchObject({ filename: '电影 shot.bin', size: 4 })
      expect(file).not.toHaveProperty('url')
      expect(JSON.stringify(a)).not.toContain(process.env.SHADOW_WORKSPACE_BUCKET!)
      await check(post(upload(input, new Uint8Array([1, 2, 3, 4]))), 409)
      await check(post(upload(input, undefined, 'renamed')), 409)
      await check(author.request(path(channel), 'POST', input), 409)
      const linkA = link(channel, a.id, file.id)
      const result = await peer.request(linkA)
      expect(result.status).toBe(200)
      expect(result.headers.get('content-type')).toContain('application/octet-stream')
      expect(result.headers.get('cache-control')).toContain('no-store')
      expect(result.headers.get('content-disposition')).toMatch(/^attachment;/)
      expect(result.headers.get('x-content-type-options')).toBe('nosniff')
      expect([...new Uint8Array(await result.arrayBuffer())]).toEqual([0, 255, 1, 2])
      const original = Buffer.from([0, 255, 1, 2])
      const key = objectKey(author.id, createHash('sha256').update(original).digest('hex'))
      const bucket = process.env.SHADOW_WORKSPACE_BUCKET!
      const store = workspaceClient()
      try {
        await store.putObject(bucket, key, Buffer.from([1, 2, 3, 4]))
        expect(await check(peer.request(linkA), 503)).toEqual({ code: 'STORAGE_UNAVAILABLE' })
      } finally {
        await store.putObject(bucket, key, original)
      }
      await check(other.request(linkA), 404)
      await check(author.request(link(second, a.id, file.id)), 404)
      await check(peer.request(link(channel, randomUUID(), file.id)), 404)
      const saved = await check(peer.request('/messages/' + a.id), 200)
      expect(saved.attachments[0].id).toBe(file.id)
      expect(saved.attachments[0]).not.toHaveProperty('url')
      expect(await usage(db, author.id)).toMatchObject({ bytes: 4, objects: 1, versions: 1 })
      const failed = { clientId: randomUUID(), content: 'over quota' }
      const rejection = await check(post(upload(failed, new Uint8Array([9]))), 413)
      expect(rejection.code).toBe('STORAGE_QUOTA_EXCEEDED')
      expect(await db.select().from(messages).where(eq(messages.authorId, author.id))).toHaveLength(
        1,
      )
      const another = await check(post(upload(failed), second))
      expect(await usage(db, author.id)).toMatchObject({ bytes: 4, objects: 1, versions: 2 })
      await check(author.request('/messages/' + another.id, 'DELETE'), 200)
      expect(await usage(db, author.id)).toMatchObject({ bytes: 4, objects: 1, versions: 1 })
      await check(other.request(link(second, another.id, another.attachments[0].id)), 404)
      await check(peer.request('/friends/blocked/' + author.id, 'PUT', {}), 200)
      await check(peer.request(linkA), 404)
      await check(post(upload(input)), 404)
      await check(peer.request('/friends/blocked/' + author.id, 'DELETE'), 200)
      await check(author.request('/messages/' + a.id, 'DELETE'), 200)
      await check(peer.request(linkA), 404)
      await check(post(upload(input)), 409)
      expect(await db.select().from(attachments).where(eq(attachments.id, file.id))).toHaveLength(0)
      expect(await usage(db, author.id)).toMatchObject({ bytes: 0, objects: 0, versions: 0 })
    })

    it('allows file-only replies in a private community thread and stops downloads on membership removal', async () => {
      const team = randomUUID(),
        room = randomUUID()
      await db.insert(servers).values({
        id: team,
        ownerId: author.id,
        name: 'Restricted',
        inviteCode: randomUUID().slice(0, 8),
      })
      try {
        await db.insert(members).values([
          { userId: author.id, serverId: team, role: 'owner' },
          { userId: peer.id, serverId: team },
        ])
        await db
          .insert(channels)
          .values({ id: room, serverId: team, isPrivate: true, name: 'Docs' })
        const root = await check(author.request(path(room), 'POST', { content: 'Parent' }))
        const thread = await check(
          author.request('/channels/' + room + '/threads', 'POST', {
            name: 'Details',
            parentMessageId: root.id,
          }),
        )
        const input = { clientId: randomUUID(), threadId: thread.id, replyToId: root.id }
        await check(post(upload(input), room, peer), 404)
        await check(post(upload(input), second), 404)
        const msg = await check(post(upload(input), room))
        expect(msg).toMatchObject({ content: '', threadId: thread.id, replyToId: root.id })
        const url = link(room, msg.id, msg.attachments[0].id)
        await check(peer.request(url), 404)
        await db.insert(channelMembers).values({ channelId: room, userId: peer.id })
        const download = await peer.request(url)
        expect(download.status).toBe(200)
        expect((await download.arrayBuffer()).byteLength).toBe(4)
        await db.delete(channelMembers).where(eq(channelMembers.channelId, room))
        await check(peer.request(url), 404)
        await check(author.request('/messages/' + msg.id, 'DELETE'), 200)
      } finally {
        await db.delete(servers).where(eq(servers.id, team))
      }
    })
  },
)
