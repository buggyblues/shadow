import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { receiveProjectAttachment } from '../src/modules/projects/routes/project-attachment'
import {
  channelInput,
  channelKey,
  channelPatch,
  memberQuery,
} from '../src/modules/projects/services/project-channels'
import {
  channelMessageInput,
  editMessageInput,
  historyInput,
  reactionInput,
} from '../src/modules/projects/services/project-messages'

it('stops oversized multipart streams before parsing even with a forged size', async () => {
  for (const length of [undefined, '1', '999999999']) {
    let reads = 0
    const block = new Uint8Array(1024 * 1024)
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (++reads > 64) controller.close()
        else controller.enqueue(block)
      },
    })
    const headers = new Headers({ 'content-type': 'multipart/form-data; boundary=upload' })
    if (length) headers.set('content-length', length)
    const req = new Request('https://hub.localhost/test', {
      method: 'POST',
      body,
      headers,
      duplex: 'half',
    } as RequestInit)
    await expect(
      receiveProjectAttachment(req, async () => {
        throw Error('Unexpected upload')
      }),
    ).rejects.toMatchObject({ status: 413, code: 'ATTACHMENT_TOO_LARGE' })
    expect(reads).toBeLessThan(length === '999999999' ? 2 : 20)
  }
})

it('limits channel administration to names and topics and preserves stable keys', () => {
  expect(channelKey.parse('general')).toBe('general')
  const id = randomUUID()
  expect(channelKey.parse(id.toUpperCase())).toBe(id)
  for (const key of ['general/a', '..', 'General', 'other-project'])
    expect(channelKey.safeParse(key).success).toBe(false)
  expect(channelInput.parse({ name: ' 🎬 ', topic: ' Topic ' })).toEqual({
    name: '🎬',
    topic: 'Topic',
  })
  expect(channelPatch.parse({ topic: null })).toEqual({ topic: null })
  for (const input of [
    {},
    { name: '  ' },
    { name: 'x'.repeat(101) },
    { topic: 't'.repeat(501) },
    { name: 'a\nb' },
    { role: 'owner' },
    { members: [] },
    { projectId: 'p' },
    { isPrivate: false },
  ])
    expect(channelPatch.safeParse(input).success).toBe(false)
  expect(memberQuery.parse({})).toEqual({ limit: 50 })
  for (const limit of ['0', '101', '-1', '1e2'])
    expect(memberQuery.safeParse({ limit }).success).toBe(false)
})

it('rejects foreign URLs, forged authors and invalid references before touching storage', () => {
  const actor = randomUUID()
  const input = { clientId: randomUUID(), content: '  Hello  ' }
  const reference = { pageId: 'page-01', nodeId: '_n:01' }
  expect(channelMessageInput.parse({ ...input, reference, mentionUserIds: [actor] })).toMatchObject(
    { content: 'Hello', reference },
  )
  for (const value of [
    { channelId: 'general' },
    { authorId: actor },
    { replyToId: 'other' },
    { mentionUserIds: [] },
    { mentionUserIds: [actor, actor.toUpperCase()] },
    { mentionUserIds: Array.from({ length: 21 }, () => randomUUID()) },
    { reference: { projectId: 'o', ...reference } },
    { reference: { pageId: 'https://example.org' } },
    { reference: { pageId: '../private' } },
    { reference: { ...reference, nodeId: 'a'.repeat(301) } },
    { reference: { ...reference, title: 'fake' } },
    { reference: { nodeId: 'n' } },
  ])
    expect(channelMessageInput.safeParse({ ...input, ...value }).success).toBe(false)
  for (const change of [
    { revision: 0 },
    { revision: 1.2 },
    { revision: 1, replyToId: actor },
    { revision: 1, mentionUserIds: [actor] },
  ])
    expect(editMessageInput.safeParse({ ...change, content: 'new' }).success).toBe(false)
  expect(historyInput.safeParse({ around: actor, before: actor }).success).toBe(false)
  expect(historyInput.safeParse({ before: actor, after: actor }).success).toBe(false)
  expect(reactionInput.safeParse('❤️').success).toBe(true)
  expect(reactionInput.safeParse('custom').success).toBe(false)
})
