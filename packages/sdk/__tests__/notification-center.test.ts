import { afterEach, expect, it, vi } from 'vitest'
import { accountContract } from '../src/account-contract'
import { ShadowClient } from '../src/client'
import {
  ShadowPlatformClient,
  type ShadowPlatformNotification,
  subscribePlatform,
} from '../src/platform-browser'

const socket = vi.hoisted(() => ({
  connected: true,
  handlers: new Map<string, () => void>(),
  on(name: string, fn: () => void) {
    this.handlers.set(name, fn)
  },
  removeAllListeners() {
    this.handlers.clear()
  },
  disconnect: vi.fn(),
}))

vi.mock('socket.io-client', () => ({ io: () => socket }))
afterEach(() => vi.unstubAllGlobals())

const origin = 'https://hub.test'
const center = origin + '/api/v1/notification-center'
const notificationId = '470e8400-e29b-41d4-a716-446655440001'
const through = 'watermark_7-mid' + 'a'.repeat(26)
const cursor = 'session_2-page' + 'b'.repeat(26)

it('keeps the center on first-party sessions and preserves limit=0 and unreadOnly=false', async () => {
  const send = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    Response.json({ items: [], nextCursor: null, watermark: null, unreadCount: 4 }),
  )
  const client = new ShadowPlatformClient(origin, send)
  const { signal } = new AbortController()
  const badge = await client.listNotifications(undefined, { limit: 0, signal })
  expect(badge).toEqual({ items: [], nextCursor: null, watermark: null, unreadCount: 4 })
  await client.listNotifications()
  await client.listNotifications(cursor, { limit: 50, unreadOnly: false })
  await client.listNotifications(null, { unreadOnly: true })
  expect(send.mock.calls.map(([url]) => url)).toEqual([
    center + '?limit=0',
    center,
    center + '?cursor=' + cursor + '&limit=50&unreadOnly=false',
    center + '?unreadOnly=true',
  ])
  expect(send.mock.calls[0]?.[1]?.signal).toBe(signal)
  for (const [, init] of send.mock.calls) {
    expect(init).toMatchObject({
      method: 'GET',
      headers: { Origin: origin },
      credentials: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
    })
    expect(new Headers(init?.headers).has('authorization')).toBe(false)
  }
  expect(ShadowClient.prototype).not.toHaveProperty('listNotifications')
  expect(client).not.toHaveProperty('notifications')
})

it('sends an empty JSON body for a single read and the session watermark for read-all without advancing channel reads', async () => {
  const calls: [string, string, string][] = []
  const client = new ShadowPlatformClient(origin, async (input, init) => {
    expect(init).toMatchObject({
      credentials: 'same-origin',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
    })
    calls.push([String(input), String(init?.method), String(init?.body)])
    return Response.json({ updated: calls.length === 1 ? 1 : 0, unreadCount: 1 })
  })
  expect(await client.readNotification(notificationId)).toEqual({ updated: 1, unreadCount: 1 })
  expect(await client.readNotification(notificationId)).toEqual({ updated: 0, unreadCount: 1 })
  await client.readNotifications(through)
  expect(() => client.readNotification('../read-all')).toThrow()
  expect(calls).toEqual([
    [center + '/' + notificationId + '/read', 'PUT', '{}'],
    [center + '/' + notificationId + '/read', 'PUT', '{}'],
    [center + '/read-all', 'PUT', JSON.stringify({ through })],
  ])
})

it('keeps first-party notification and project invalidations independent and unregisters each on logout', () => {
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  vi.stubGlobal('document', document)
  vi.stubGlobal('window', { location: { origin } })
  const refresh = vi.fn()
  const revoked = vi.fn()
  const stop = subscribePlatform(refresh, revoked)
  expect([...socket.handlers.keys()].filter((name) => name.startsWith('notification:'))).toEqual([
    'notification:changed',
  ])
  socket.handlers.get('notification:changed')?.()
  socket.handlers.get('project:changed')?.()
  document.visibilityState = 'hidden'
  socket.handlers.get('notification:changed')?.()
  socket.handlers.get('project:changed')?.()
  document.visibilityState = 'visible'
  document.dispatchEvent(new Event('visibilitychange'))
  socket.handlers.get('auth:session-revoked')?.()
  expect(revoked).toHaveBeenCalledTimes(1)
  stop()
  document.dispatchEvent(new Event('visibilitychange'))
  expect(refresh.mock.calls).toEqual([['notification'], ['project'], ['visible']])
  expect(socket.handlers.size).toBe(0)
  expect(socket.disconnect).toHaveBeenCalledTimes(1)
})

it('publishes the lightweight count and UUID receipt contract with required session and write origin', () => {
  const { paths } = accountContract('session')
  const route = '/api/v1/notification-center'
  expect(paths[route]?.get?.parameters).toContainEqual({
    in: 'query',
    name: 'limit',
    schema: { type: 'integer', minimum: 0, maximum: 50, default: 20 },
  })
  expect(paths[route + '/{id}/read']?.put?.parameters).toContainEqual({
    in: 'path',
    name: 'id',
    required: true,
    schema: { type: 'string', format: 'uuid' },
  })
  for (const action of ['/{id}/read', '/read-all']) {
    expect(paths[route + action]?.put).toMatchObject({
      security: [{ accountCookie: [] }],
      parameters: expect.arrayContaining([
        expect.objectContaining({ in: 'header', name: 'Origin', required: true }),
      ]),
      requestBody: { required: true },
    })
  }
})

it('keeps every public notification kind tied to its permitted target and excludes ordinary project messages', () => {
  const expected = {
    'project.mention': 'project',
    'project.reply': 'project',
    'creator.followed': 'creator',
    'note.liked': 'note',
    'note.commented': 'note',
    'comment.replied': 'note',
    'note.rated': 'note',
    'dm.message': 'message',
    'message.mention': 'message',
    'message.reply': 'message',
    'project.invited': 'projectInvitation',
    'project.accepted': 'projectInvitation',
    'friend.requested': 'friendRequest',
    'server.join_requested': 'serverRequest',
    'server.join_approved': 'serverRequest',
    'server.join_rejected': 'serverRequest',
    'channel.join_requested': 'channelRequest',
    'channel.join_approved': 'channelRequest',
    'channel.join_rejected': 'channelRequest',
    'order.paid': 'order',
    'order.shipped': 'order',
  } satisfies Record<
    ShadowPlatformNotification['kind'],
    ShadowPlatformNotification['target']['type']
  >
  const { paths } = accountContract('session')
  type Variant = {
    properties: {
      kind: { enum?: string[]; const?: string }
      target: { properties: { type: { const: string } } }
    }
  }
  const response = paths['/api/v1/notification-center']?.get?.responses as {
    200: {
      content: {
        'application/json': { schema: { properties: { items: { items: { oneOf: Variant[] } } } } }
      }
    }
  }
  const variants = response[200].content['application/json'].schema.properties.items.items.oneOf
  const entries = variants.flatMap(({ properties: { kind, target } }) =>
    (kind.enum ?? [kind.const]).map((name) => [name, target.properties.type.const]),
  )
  expect(entries).toHaveLength(Object.keys(expected).length)
  expect(Object.fromEntries(entries)).toEqual(expected)
})
