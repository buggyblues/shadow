// Both the request path and the batched account socket path resolve these
// facts from current database rows. Project rooms have their own membership.
export type ChannelFacts = {
  kind: 'server' | 'dm' | 'project'
  serverId: string | null
  isPrivate: boolean
  dmUserAId: string | null
  dmUserBId: string | null
}
export function directPeer(channel: ChannelFacts, userId: string) {
  if (channel.kind !== 'dm') return null
  if (channel.dmUserAId === userId) return channel.dmUserBId
  if (channel.dmUserBId === userId) return channel.dmUserAId
  return null
}
// Space membership lets people browse public rooms. A Bot must always
// be installed in the specific channel, including for delegated sends.
export function canBrowseChannel(isPrivate: boolean, role: string, isBot = false) {
  return !isBot && (!isPrivate || role === 'owner' || role === 'admin')
}
export function channelDecision(
  channel: ChannelFacts,
  userId: string,
  serverRole: string | null,
  joined: boolean,
  blocked: boolean,
  isBot = false,
) {
  const deny = (status: 403 | 404, error: string) => ({
    ok: false,
    canManage: false,
    status,
    error,
  })
  const allow = (canManage = false) => ({
    ok: true,
    canManage,
    status: undefined,
    error: undefined,
  })
  if (channel.kind === 'dm') {
    return joined && directPeer(channel, userId) && !blocked
      ? allow()
      : deny(403, 'Not a participant of this direct channel')
  }
  if (channel.kind !== 'server' || !channel.serverId) return deny(404, 'Channel not found')
  if (!serverRole) return deny(403, 'Not a member of this server')
  const canManage = serverRole === 'owner' || serverRole === 'admin'
  if (!joined && !canBrowseChannel(channel.isPrivate, serverRole, isBot))
    return deny(403, 'Not a member of this channel')
  return allow(canManage)
}
