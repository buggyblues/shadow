// Older clients and shared links still use /spaces/:slug?app=… or ?channel=….
export function spaceDestination(
  serverSlug: string,
  search: {
    channel?: string
    dm?: string
    app?: string
    appPath?: string
    builtin?: string
  },
) {
  const params = { serverSlug }
  if (search.dm) return { to: '/dm/$dmChannelId', params: { dmChannelId: search.dm } } as const
  if (search.app)
    return {
      to: '/servers/$serverSlug/space-apps/$appKey',
      params: { serverSlug, appKey: search.app },
      search: { appPath: search.appPath },
    } as const
  if (search.channel)
    return {
      to: '/servers/$serverSlug/channels/$channelId',
      params: { serverSlug, channelId: search.channel },
    } as const
  switch (search.builtin) {
    case 'workspace':
      return { to: '/servers/$serverSlug/workspace', params } as const
    case 'shop':
      return { to: '/servers/$serverSlug/shop', params } as const
    case 'app-store':
      return { to: '/servers/$serverSlug/space-apps', params } as const
    case 'server-settings':
      return { to: '/servers/$serverSlug/members', params } as const
    case 'cloud-computers':
    case 'shadow-cloud':
      return { to: '/computers' } as const
    case 'discover':
      return { to: '/discover' } as const
    case 'my-buddies':
      return { to: '/settings/buddy' } as const
    case 'contacts':
      return { to: '/settings/friends' } as const
    case 'tasks':
      return { to: '/settings/tasks' } as const
    case 'wallet':
      return { to: '/settings/wallet' } as const
    case 'profile':
      return { to: '/settings/profile' } as const
    case 'settings':
      return { to: '/settings/account' } as const
    default:
      return { to: '/servers/$serverSlug', params } as const
  }
}
