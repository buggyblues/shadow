import type { ShadowPlatformNotification } from '@shadowob/sdk/platform'

export type NotificationTarget = ShadowPlatformNotification['target']
export type JoinTarget = Extract<NotificationTarget, { type: 'serverRequest' | 'channelRequest' }>
export type Decision = 'approved' | 'rejected'

export const notificationKeys = {
  all: ['notification-center'] as const,
  count: (userId: string) => ['notification-center', userId, 'count'] as const,
  lists: (userId: string) => ['notification-center', userId, 'list'] as const,
  list: (userId: string, unread: boolean) => [...notificationKeys.lists(userId), unread] as const,
}

export function pendingJoin(item: ShadowPlatformNotification): JoinTarget | null {
  if (item.kind !== 'server.join_requested' && item.kind !== 'channel.join_requested') return null
  return item.target.status === 'pending' ? item.target : null
}

export function reviewPath(target: JoinTarget) {
  const id = encodeURIComponent(target.requestId)
  return target.type === 'channelRequest'
    ? '/api/channel-join-requests/' + id
    : '/api/servers/join-requests/' + id
}

// Only these destinations are understood by the Hub. Never follow a URL supplied by an event.
export function hubDestination(
  target: Extract<
    NotificationTarget,
    { type: 'creator' | 'note' | 'project' | 'projectInvitation' }
  >,
  hostname: string,
) {
  const base =
    hostname === 'hub.ninoid.com'
      ? ''
      : ['localhost', '127.0.0.1', '[::1]'].includes(hostname)
        ? '/community'
        : 'https://hub.ninoid.com'
  if (target.type === 'projectInvitation') return base + '/cloud?notifications=1'
  if (target.type === 'creator') return base + '/creators/' + encodeURIComponent(target.handle)
  if (target.type === 'note') {
    const params = new URLSearchParams()
    if (target.commentId) params.set('comment', target.commentId)
    return base + '/notes/' + encodeURIComponent(target.noteId) + (params.size ? '?' + params : '')
  }
  const params = new URLSearchParams({
    tab: 'chat',
    project: target.projectId,
    channel: target.channelId,
    message: target.messageId,
  })
  return base + '/cloud?' + params
}

export function accountDestination(
  target: Exclude<
    Extract<ShadowPlatformNotification, { source: 'account' }>['target'],
    { type: 'projectInvitation' }
  >,
  focus: string,
) {
  switch (target.type) {
    case 'friendRequest':
      return { to: '/settings/friends', search: { request: target.requestId, focus } } as const
    case 'order':
      return {
        to: '/settings/wallet/orders/$entitlementId',
        params: { entitlementId: target.orderId },
        search: { by: 'order' },
      } as const
    case 'channelRequest':
      return {
        to: '/servers/$serverSlug/channels/$channelId',
        params: { serverSlug: target.serverId, channelId: target.channelId },
      } as const
    case 'serverRequest':
      return { to: '/servers/$serverSlug', params: { serverSlug: target.serverId } } as const
    case 'message': {
      const search = {
        msg: target.messageId,
        focus,
        ...(target.threadId ? { thread: target.threadId } : {}),
      }
      return target.serverId
        ? ({
            to: '/servers/$serverSlug/channels/$channelId',
            params: { serverSlug: target.serverId, channelId: target.channelId },
            search,
          } as const)
        : ({ to: '/dm/$dmChannelId', params: { dmChannelId: target.channelId }, search } as const)
    }
  }
}
