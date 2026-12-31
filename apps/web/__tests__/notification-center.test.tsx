import type { ShadowPlatformNotification } from '@shadowob/sdk/platform'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { NotificationCenter } from '../src/components/notification/notification-center'
import {
  accountDestination,
  hubDestination,
  pendingJoin,
  reviewPath,
} from '../src/lib/notification-center'

const actions = vi.hoisted(() => ({ navigate: vi.fn(), review: vi.fn(), toast: vi.fn() }))
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => actions.navigate }))
vi.mock('../src/lib/api', () => ({ fetchApi: actions.review }))
vi.mock('../src/lib/toast', () => ({ showToast: actions.toast }))
vi.mock('../src/hooks/use-deferred-query-enabled', () => ({ useDeferredQueryEnabled: () => true }))
vi.mock('../src/stores/auth.store', () => ({
  useAuthStore: Object.assign(() => 'signed-in-user', {
    getState: () => ({ user: { id: 'signed-in-user' } }),
  }),
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}))

let client: QueryClient
beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
})
afterEach(() => {
  cleanup()
  client.clear()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})
const dm: ShadowPlatformNotification = {
  id: 'c3f4d259-d6a4-463b-a0d0-ed38f1048561',
  source: 'account',
  read: false,
  kind: 'dm.message',
  createdAt: '2026-01-01T10:55:00Z',
  actorName: 'Lin',
  title: 'Direct message',
  preview: 'A private message',
  target: {
    type: 'message',
    messageId: 'message',
    channelId: 'chat',
    serverId: null,
    threadId: null,
  },
}
const request: ShadowPlatformNotification = {
  id: 'bb08dce0-a1c5-4557-8075-d558da629928',
  source: 'account',
  read: false,
  kind: 'channel.join_requested',
  createdAt: '2026-01-01T10:35:00Z',
  actorName: 'June',
  title: 'Channel request',
  preview: null,
  target: {
    type: 'channelRequest',
    channelId: 'channel',
    requestId: 'request',
    serverId: 'server',
    status: 'pending',
  },
}
it('maps verified destinations, including replies, friendship requests, orders and Hub comments', () => {
  expect(
    accountDestination(
      {
        type: 'message',
        serverId: 'room',
        channelId: 'channel',
        messageId: 'reply',
        threadId: 'thread',
      },
      'a',
    ),
  ).toEqual({
    to: '/servers/$serverSlug/channels/$channelId',
    params: { serverSlug: 'room', channelId: 'channel' },
    search: { msg: 'reply', thread: 'thread', focus: 'a' },
  })
  expect(accountDestination({ type: 'friendRequest', requestId: 'pending' }, 'b')).toEqual({
    to: '/settings/friends',
    search: { request: 'pending', focus: 'b' },
  })
  expect(accountDestination({ type: 'order', orderId: 'paid' }, 'c')).toEqual({
    to: '/settings/wallet/orders/$entitlementId',
    params: { entitlementId: 'paid' },
    search: { by: 'order' },
  })
  expect(
    hubDestination({ type: 'note', noteId: 'a/b', commentId: 'c&query' }, 'api.ninoid.com'),
  ).toBe('https://hub.ninoid.com/notes/a%2Fb?comment=c%26query')
  expect(hubDestination({ type: 'creator', handle: 'a/b' }, 'hub.ninoid.com')).toBe(
    '/creators/a%2Fb',
  )
  expect(
    hubDestination(
      {
        type: 'project',
        projectId: 'project',
        channelId: 'general',
        messageId: 'm?1',
        channelName: 'General',
      },
      'localhost',
    ),
  ).toBe('/community/cloud?tab=chat&project=project&channel=general&message=m%3F1')
})
it('only offers business actions on pending join requests and preserves their dedicated endpoints', () => {
  const target = pendingJoin(request)
  expect(target).toBeTruthy()
  expect(reviewPath(target!)).toBe('/api/channel-join-requests/request')
  expect(
    reviewPath({ type: 'serverRequest', serverId: 'server', requestId: 'id', status: 'pending' }),
  ).toBe('/api/servers/join-requests/id')
  expect(pendingJoin(dm)).toBeNull()
  expect(
    pendingJoin({
      ...request,
      kind: 'channel.join_requested',
      source: 'account',
      target: {
        type: 'channelRequest',
        serverId: 'server',
        channelId: 'channel',
        requestId: 'r',
        status: 'approved',
      },
    }),
  ).toBeNull()
})

function mount() {
  render(
    <QueryClientProvider client={client}>
      <NotificationCenter />
    </QueryClientProvider>,
  )
  return userEvent.setup()
}
function serve() {
  let items = [dm, request]
  const http = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const unreadCount = items.filter((n) => !n.read).length
    if (init?.method === 'PUT') {
      items = items.map((n) =>
        url.pathname.endsWith('read-all') || url.pathname.includes(n.id) ? { ...n, read: true } : n,
      )
      return Response.json({ updated: 1, unreadCount: items.filter((n) => !n.read).length })
    }
    if (url.searchParams.get('limit') === '0')
      return Response.json({ items: [], unreadCount, watermark: null, nextCursor: null })
    const offset = url.searchParams.has('cursor') ? 1 : 0
    const filtered =
      url.searchParams.get('unreadOnly') === 'true' ? items.filter((n) => !n.read) : items
    return Response.json({
      items: filtered.slice(offset, offset + 1),
      unreadCount,
      watermark: offset ? null : 'opaque-snapshot',
      nextCursor: offset + 1 < filtered.length ? 'opaque/next' : null,
    })
  })
  vi.stubGlobal('fetch', http)
  return http
}
it('uses cookie-only count requests, defers message content, paginates and reads through the first-page watermark', async () => {
  const http = serve()
  const user = mount()
  await waitFor(() => expect(http).toHaveBeenCalledTimes(1))
  expect(http.mock.calls[0]?.[0]).toBe('http://localhost/api/v1/notification-center?limit=0')
  expect(http.mock.calls[0]?.[1]?.credentials).toBe('same-origin')
  expect(new Headers(http.mock.calls[0]?.[1]?.headers).has('Authorization')).toBe(false)
  await user.click(await screen.findByRole('button', { name: 'notification.unreadCount' }))
  await screen.findByText('A private message')
  expect(screen.queryByText('Channel request')).toBeNull()
  await user.click(await screen.findByRole('button', { name: 'common.loadMore' }))
  await screen.findByText('Channel request')
  await user.click(screen.getByRole('button', { name: 'notification.markAllRead' }))
  await waitFor(() =>
    expect(http).toHaveBeenCalledWith(
      'http://localhost/api/v1/notification-center/read-all',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ through: 'opaque-snapshot' }),
      }),
    ),
  )
  expect(actions.review).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: 'notification.unread' }))
  await screen.findByText('notification.caughtUp')
})
it('reads one message on activation and never treats the click as an approval', async () => {
  const http = serve()
  const user = mount()
  await user.click(await screen.findByRole('button', { name: 'notification.unreadCount' }))
  await user.click(await screen.findByText('A private message'))
  await waitFor(() =>
    expect(actions.navigate).toHaveBeenCalledWith({
      to: '/dm/$dmChannelId',
      params: { dmChannelId: 'chat' },
      search: { msg: 'message', focus: expect.any(String) },
    }),
  )
  expect(http).toHaveBeenCalledWith(
    'http://localhost/api/v1/notification-center/' + dm.id + '/read',
    expect.objectContaining({ method: 'PUT', body: '{}' }),
  )
  expect(actions.review).not.toHaveBeenCalled()
})
it('uses an explicit approval control without marking the entire inbox read', async () => {
  const http = serve()
  const user = mount()
  await user.click(await screen.findByRole('button', { name: 'notification.unreadCount' }))
  await user.click(await screen.findByRole('button', { name: 'common.loadMore' }))
  await user.click(await screen.findByRole('button', { name: 'notification.approve' }))
  await waitFor(() =>
    expect(actions.review).toHaveBeenCalledWith('/api/channel-join-requests/request', {
      method: 'PATCH',
      body: JSON.stringify({ status: 'approved' }),
    }),
  )
  expect(http.mock.calls.some(([, opts]) => opts?.method === 'PUT')).toBe(false)
  expect(actions.navigate).not.toHaveBeenCalled()
})

it('drops private list pages when the panel closes and revalidates before showing content on reopen', async () => {
  const http = serve()
  const user = mount()
  await user.click(await screen.findByRole('button', { name: 'notification.unreadCount' }))
  await screen.findByText('A private message')
  await user.click(screen.getByRole('button', { name: 'common.close' }))
  await waitFor(() =>
    expect(
      client.getQueriesData({ queryKey: ['notification-center', 'signed-in-user', 'list'] }),
    ).toHaveLength(0),
  )
  http.mockResolvedValueOnce(Response.json({ code: 'AUTHENTICATION_REQUIRED' }, { status: 401 }))
  await user.click(screen.getByRole('button', { name: 'notification.unreadCount' }))
  await screen.findByRole('alert')
  expect(screen.queryByText('A private message')).toBeNull()
  expect(actions.navigate).not.toHaveBeenCalled()
})
it('does not follow a notification that was revoked between display and activation', async () => {
  const http = serve()
  const user = mount()
  await user.click(await screen.findByRole('button', { name: 'notification.unreadCount' }))
  const body = await screen.findByText('A private message')
  http.mockResolvedValueOnce(Response.json({ code: 'NOTIFICATION_UNAVAILABLE' }, { status: 404 }))
  await user.click(body)
  await waitFor(() =>
    expect(actions.toast).toHaveBeenCalledWith('notification.unavailable', 'error'),
  )
  expect(actions.navigate).not.toHaveBeenCalled()
  expect(actions.review).not.toHaveBeenCalled()
})
