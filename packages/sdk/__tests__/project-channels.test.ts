import { expect, it, vi } from 'vitest'
import { accountContract } from '../src/account-contract'
import {
  SHADOW_PROJECT_ATTACHMENT_MAX_BYTES,
  SHADOW_PROJECT_EMOJI,
  ShadowPlatformClient,
} from '../src/platform'

const origin = 'https://hub.test'
const projectId = 'P:01'
const channelId = '450e8400-e29b-41d4-a716-446655440001'
const messageId = '450e8400-e29b-41d4-a716-446655440002'
const userId = '450e8400-e29b-41d4-a716-446655440003'
const clientId = '450e8400-e29b-41d4-a716-446655440004'
const path = '/api/v1/project-services/P%3A01'
const channels = path + '/channels'
const room = channels + '/' + channelId
const messages = room + '/messages'

function capture() {
  const calls: [string, string, unknown][] = []
  const send = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(init).toMatchObject({ credentials: 'same-origin', redirect: 'error', cache: 'no-store' })
    const headers = new Headers(init?.headers)
    expect(headers.get('Origin')).toBe(origin)
    expect(headers.get('Authorization')).toBeNull()
    expect(headers.get('Content-Type')).toBe(init?.body ? 'application/json' : null)
    const url = new URL(String(input))
    expect(url.origin).toBe(origin)
    calls.push([
      init?.method ?? 'GET',
      url.pathname + url.search,
      init?.body ? JSON.parse(String(init.body)) : null,
    ])
    return Response.json({})
  })
  return { client: new ShadowPlatformClient(origin, send), calls, send }
}

it('lists project members, creates a channel, clears its topic and archives it without a DELETE body', async () => {
  const { client, calls, send } = capture()
  const { signal } = new AbortController()
  await client.listProjectMembers(projectId, { after: userId, limit: 100, signal })
  await client.listProjectChannels(projectId, signal)
  await client.createProjectChannel(projectId, { name: '素材', topic: '收集参考' })
  await client.updateProjectChannel(projectId, channelId, { topic: null })
  await client.archiveProjectChannel(projectId, channelId)
  expect(calls).toEqual([
    ['GET', path + '/members?after=' + userId + '&limit=100', null],
    ['GET', channels, null],
    ['POST', channels, { name: '素材', topic: '收集参考' }],
    ['PATCH', room, { topic: null }],
    ['DELETE', room, null],
  ])
  for (const i of [0, 1]) expect(send.mock.calls[i]?.[1]?.signal).toBe(signal)
})

it('keeps both scroll directions distinct from deep links and rejects conflicting cursors or injected paths', async () => {
  const { client, calls, send } = capture()
  const { signal } = new AbortController()
  await client.projectChannelMessages(projectId, 'general')
  await client.projectChannelMessages(projectId, channelId, { around: messageId, signal })
  await client.projectChannelMessages(projectId, channelId, { before: messageId })
  await client.projectChannelMessages(projectId, channelId, { after: messageId })
  expect(() =>
    client.projectChannelMessages(projectId, channelId, { before: messageId, around: messageId }),
  ).toThrow()
  expect(() => client.projectChannelMessages(projectId, '..')).toThrow()
  expect(() => client.deleteProjectChannelMessage(projectId, channelId, 'a/b')).toThrow()
  expect(() => client.listProjectChannels('%2F')).toThrow()
  expect(send.mock.calls[1]?.[1]?.signal).toBe(signal)
  expect(calls.map(([, p]) => p)).toEqual([
    channels + '/general/messages',
    messages + '?around=' + messageId,
    messages + '?before=' + messageId,
    messages + '?after=' + messageId,
  ])
})

it('keeps client IDs, reply targets, mentions and anchors stable on resend and sends only text plus revision on edit', async () => {
  const { client, calls } = capture()
  const input = {
    clientId,
    content: '看这里',
    replyToId: messageId,
    mentionUserIds: [userId],
    reference: { pageId: 'p:1', nodeId: 'node-1' },
  }
  await client.sendProjectChannelMessage(projectId, channelId, input)
  await client.sendProjectChannelMessage(projectId, channelId, input)
  const edit = { content: '看这里！', revision: 1 }
  await client.editProjectChannelMessage(projectId, channelId, messageId, edit)
  await client.addProjectChannelReaction(projectId, channelId, messageId, '❤️')
  await client.removeProjectChannelReaction(projectId, channelId, messageId, '❤️')
  await client.deleteProjectChannelMessage(projectId, channelId, messageId)
  await client.readProjectChannelMessages(projectId, channelId, messageId)
  const item = messages + '/' + messageId
  const reaction = item + '/reactions/%E2%9D%A4%EF%B8%8F'
  expect(calls).toEqual([
    ['POST', messages, input],
    ['POST', messages, input],
    ['PATCH', item, edit],
    ['PUT', reaction, null],
    ['DELETE', reaction, null],
    ['DELETE', item, null],
    ['PUT', room + '/read', { through: messageId }],
  ])
})

it('reports stale revisions to callers without blindly retrying', async () => {
  const send = vi.fn(async () =>
    Response.json({ code: 'MESSAGE_REVISION_CONFLICT' }, { status: 409 }),
  )
  const client = new ShadowPlatformClient(origin, send)
  await expect(
    client.editProjectChannelMessage(projectId, channelId, messageId, {
      content: 'x',
      revision: 1,
    }),
  ).rejects.toMatchObject({ code: 'MESSAGE_REVISION_CONFLICT', status: 409 })
  expect(send).toHaveBeenCalledTimes(1)
})

it('publishes the same channel limits, emoji and reply/mention contract served to SDK consumers', () => {
  const { paths } = accountContract('session')
  const route = '/api/v1/project-services/{projectId}/channels/{channelId}/messages'
  expect(paths[route]?.post).toMatchObject({
    security: [{ accountCookie: [] }],
    requestBody: {
      content: {
        'application/json': {
          schema: {
            required: ['clientId', 'content'],
            properties: {
              content: { minLength: 1, maxLength: 8000 },
              replyToId: { format: 'uuid' },
              mentionUserIds: {
                items: { format: 'uuid' },
                minItems: 1,
                maxItems: 20,
                uniqueItems: true,
              },
            },
          },
        },
      },
    },
  })
  expect(paths[route]?.get).toMatchObject({
    parameters: expect.arrayContaining(
      ['before', 'around', 'after'].map((name) =>
        expect.objectContaining({
          in: 'query',
          name,
          schema: expect.objectContaining({ format: 'uuid' }),
        }),
      ),
    ),
  })
  const reactions = paths[route + '/{messageId}/reactions/{emoji}']
  for (const method of ['put', 'delete']) {
    expect(reactions?.[method]?.parameters).toContainEqual({
      in: 'path',
      name: 'emoji',
      required: true,
      schema: { type: 'string', enum: SHADOW_PROJECT_EMOJI },
    })
    expect(reactions?.[method]).not.toHaveProperty('requestBody')
  }
})

it('combines paging with exactly one message filter and uses bodyless pin requests', async () => {
  const { client, calls } = capture()
  await client.projectChannelMessages(projectId, channelId, { q: ' 草 图%_& ', before: messageId })
  await client.projectChannelMessages(projectId, channelId, { pinned: true, after: messageId })
  await client.projectChannelMessages(projectId, channelId, { thread: messageId })
  await client.projectChannelMessages(projectId, channelId, { pinned: false })
  await client.pinProjectChannelMessage(projectId, channelId, messageId)
  await client.unpinProjectChannelMessage(projectId, channelId, messageId)
  for (const filter of [
    { q: ' ' },
    { q: 'x'.repeat(129) },
    { q: 'x', thread: messageId },
    { pinned: true, thread: messageId },
    { around: messageId, q: 'x' },
  ])
    expect(() => client.projectChannelMessages(projectId, channelId, filter)).toThrow()
  expect(calls).toEqual([
    ['GET', messages + '?before=' + messageId + '&q=%E8%8D%89+%E5%9B%BE%25_%26', null],
    ['GET', messages + '?after=' + messageId + '&pinned=true', null],
    ['GET', messages + '?thread=' + messageId, null],
    ['GET', messages, null],
    ['PUT', messages + '/' + messageId + '/pin', null],
    ['DELETE', messages + '/' + messageId + '/pin', null],
  ])
})

it('encodes one binary file and JSON message as multipart, then downloads through the same authenticated origin', async () => {
  const attachmentId = '450e8400-e29b-41d4-a716-446655440005'
  const bytes = new Uint8Array([0, 255, 128, 13, 10])
  const file = new File([bytes], '草图 + 试色.bin', { type: 'application/octet-stream' })
  const input = {
    clientId,
    replyToId: messageId,
    mentionUserIds: [userId],
    reference: { pageId: 'page-1' },
  }
  const { signal } = new AbortController()
  const send = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    expect(init).toMatchObject({ credentials: 'same-origin', redirect: 'error', cache: 'no-store' })
    expect(init?.signal).toBe(signal)
    const headers = new Headers(init?.headers)
    expect(headers.get('Origin')).toBe(origin)
    expect(headers.has('Authorization')).toBe(false)
    expect(headers.has('Content-Type')).toBe(false)
    if (init?.method === 'POST') {
      expect(url).toBe(origin + messages + '/attachments')
      const req = new Request(url, init)
      expect(req.headers.get('Content-Type')).toMatch(/^multipart\/form-data; boundary=/)
      const body = await req.formData()
      expect([...body.keys()].sort()).toEqual(['file', 'message'])
      expect(JSON.parse(String(body.get('message')))).toEqual(input)
      const received = body.get('file') as File
      expect(received.name).toBe(file.name)
      expect(received.type).toBe(file.type)
      expect(new Uint8Array(await received.arrayBuffer())).toEqual(bytes)
      return Response.json({
        id: messageId,
        attachments: [
          { id: attachmentId, filename: file.name, contentType: file.type, size: file.size },
        ],
      })
    }
    expect(init?.method).toBe('GET')
    expect(url).toBe(origin + messages + '/' + messageId + '/attachments/' + attachmentId)
    return new Response(bytes, { headers: { 'Content-Type': file.type } })
  })
  const client = new ShadowPlatformClient(origin, send)
  const sent = await client.sendProjectChannelAttachment(projectId, channelId, input, file, signal)
  expect(sent.attachments[0]?.filename).toBe(file.name)
  const response = await client.downloadProjectChannelAttachment(
    projectId,
    channelId,
    sent.id,
    attachmentId,
    signal,
  )
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes)
  expect(send).toHaveBeenCalledTimes(2)
})

it('rejects invalid files locally and surfaces denial on a previously visible attachment', async () => {
  const send = vi.fn(async () =>
    Response.json({ code: 'PROJECT_OR_RESOURCE_UNAVAILABLE' }, { status: 404 }),
  )
  const client = new ShadowPlatformClient(origin, send)
  expect(SHADOW_PROJECT_ATTACHMENT_MAX_BYTES).toBe(16777216)
  for (const file of [
    new File([], 'empty.bin'),
    new File(['x'], 'dir/path.txt'),
    new File(['x'], 'bad\nname'),
    new File(['x'], '图'.repeat(86)),
    { size: SHADOW_PROJECT_ATTACHMENT_MAX_BYTES + 1, name: 'big.bin' } as File,
  ])
    expect(() =>
      client.sendProjectChannelAttachment(projectId, channelId, { clientId }, file),
    ).toThrow()
  expect(() =>
    client.downloadProjectChannelAttachment(projectId, channelId, messageId, 'a/b'),
  ).toThrow()
  await expect(
    client.downloadProjectChannelAttachment(projectId, channelId, messageId, userId),
  ).rejects.toMatchObject({ code: 'PROJECT_OR_RESOURCE_UNAVAILABLE', status: 404 })
  expect(send).toHaveBeenCalledTimes(1)
})

it('describes multipart uploads, private downloads and bodyless pins in the account API', () => {
  const { paths } = accountContract('session')
  const base = '/api/v1/project-services/{projectId}/channels/{channelId}/messages'
  expect(paths[base + '/attachments']?.post?.requestBody).toMatchObject({
    required: true,
    content: {
      'multipart/form-data': {
        schema: {
          required: ['file', 'message'],
          properties: {
            file: {
              format: 'binary',
              minLength: 1,
              maxLength: SHADOW_PROJECT_ATTACHMENT_MAX_BYTES,
            },
            message: {
              type: 'string',
              contentMediaType: 'application/json',
              contentSchema: { required: ['clientId'] },
            },
          },
        },
      },
    },
  })
  expect(paths[base + '/{messageId}/attachments/{attachmentId}']?.get?.responses).toMatchObject({
    200: {
      content: { 'application/octet-stream': { schema: { format: 'binary' } } },
      headers: { 'Cache-Control': { schema: { const: 'private, no-store' } } },
    },
  })
  const pin = paths[base + '/{messageId}/pin']
  expect(Object.keys(pin ?? {}).sort()).toEqual(['delete', 'put'])
  for (const method of ['put', 'delete']) expect(pin?.[method]).not.toHaveProperty('requestBody')
})
