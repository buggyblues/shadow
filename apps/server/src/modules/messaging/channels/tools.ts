import type { AppContainer } from '../../../bootstrap/services'
import { normalizeSlashCommands } from '../../agents/services/bot.service'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export function channelTools(container: AppContainer) {
  // Helper: resolve serverId param (UUID or slug) to UUID
  async function resolveServerId(param: string): Promise<string> {
    if (UUID_RE.test(param)) return param
    const serverDao = container.resolve('serverDao')
    const server = await serverDao.findBySlug(param)
    if (!server) throw Object.assign(new Error('Server not found'), { status: 404 })
    return server.id
  }

  function requireServerChannel(channel: { kind: string; serverId: string | null }) {
    if (channel.kind !== 'server' || !channel.serverId) {
      throw Object.assign(new Error('This operation only supports server channels'), {
        status: 400,
      })
    }
    return channel.serverId
  }

  async function emitChannelEventToServerMembers(
    eventName: 'channel:created' | 'channel:updated' | 'channel:deleted',
    channel: { id: string; kind: string; serverId: string | null; isPrivate: boolean },
    payload: Record<string, unknown>,
  ) {
    const serverId = requireServerChannel(channel)
    try {
      const io = container.resolve('io')
      const serverDao = container.resolve('serverDao')
      const members = await serverDao.getMembers(serverId)
      const event = { ...payload, id: channel.id, serverId }
      const joined = channel.isPrivate
        ? new Set(
            (await container.resolve('channelMemberDao').getMembers(channel.id)).map(
              (m) => m.userId,
            ),
          )
        : null
      if (!channel.isPrivate) io.to(`channel:${channel.id}`).emit(eventName, event)
      for (const member of members) {
        if (
          !member.user?.isBot &&
          (!joined || member.role !== 'member' || joined.has(member.userId))
        ) {
          io.to(`user:${member.userId}`).emit(eventName, event)
        }
      }
    } catch {
      /* non-critical broadcast failure */
    }
  }

  async function getAccessStatus(channelId: string, userId: string) {
    const channelJoinRequestDao = container.resolve('channelJoinRequestDao')
    const channelAccessService = container.resolve('channelAccessService')
    const access = await channelAccessService.getAccess(channelId, userId)
    if (!access.channel)
      throw Object.assign(new Error(access.error ?? 'Channel not found'), {
        status: access.status ?? 404,
      })
    const channel = access.channel
    if (!access.ok && (channel.kind !== 'server' || !access.serverMember || channel.isShopSupport))
      throw Object.assign(new Error('Channel access denied'), { status: 403 })
    const serverMember = access.serverMember ?? null
    const channelMember = access.channelMember ?? null
    const canManage = access.canManage
    const canAccess = access.canAccess
    const joinRequest =
      channel.kind === 'server' && serverMember && channel.isPrivate && !channelMember && !canManage
        ? await channelJoinRequestDao.findByChannelAndUser(channelId, userId)
        : null

    return {
      channel,
      serverMember,
      channelMember,
      isServerMember: Boolean(serverMember),
      isChannelMember: Boolean(channelMember),
      canManage,
      canAccess,
      requiresApproval: Boolean(serverMember && channel.isPrivate && !channelMember && !canManage),
      joinRequestStatus: joinRequest?.status ?? null,
      joinRequestId: joinRequest?.id ?? null,
    }
  }

  function publicAccessStatus(access: Awaited<ReturnType<typeof getAccessStatus>>) {
    const { serverMember: _serverMember, channelMember: _channelMember, ...publicAccess } = access
    if (publicAccess.canAccess) return publicAccess
    const { id, name, kind, serverId, isPrivate, isArchived } = publicAccess.channel
    return { ...publicAccess, channel: { id, name, kind, serverId, isPrivate, isArchived } }
  }

  async function getSlashCommandsForChannel(id: string, requesterId: string) {
    const channelService = container.resolve('channelService')
    const channel = await channelService.getById(id)

    if (channel.kind === 'dm') {
      await channelService.getDirectChannelById(id, requesterId)
      const peer = await channelService.findDirectPeer(id, requesterId)
      if (!peer?.isBot) return { commands: [] }

      const agentDao = container.resolve('agentDao')
      const agents = await agentDao.findByUserIds([peer.id])
      return {
        commands: agents.flatMap((agent) =>
          normalizeSlashCommands((agent.config as Record<string, unknown>)?.slashCommands).map(
            (command) => ({
              ...command,
              botId: agent.id,
              botUserId: agent.userId,
              botUsername: peer.username,
              botDisplayName: peer.displayName ?? peer.username ?? null,
            }),
          ),
        ),
      }
    }

    const serverId = requireServerChannel(channel)
    await container.resolve('channelAccessService').assertCanRead(id, requesterId)

    const members = await channelService.getChannelMembers(id, serverId)
    return getSlashCommandsForServerMembers(members)
  }

  async function getSlashCommandsForServerMembers(
    members: Array<{
      userId: string
      user?: {
        isBot?: boolean | null
        username?: string | null
        displayName?: string | null
      } | null
    }>,
  ) {
    const agentDao = container.resolve('agentDao')
    const botMembers = members.filter((member) => member.user?.isBot)
    const botUserIds = botMembers.map((member) => member.userId)
    if (botUserIds.length === 0) return { commands: [] }

    const agents = await agentDao.findByUserIds(botUserIds)
    const memberByUserId = new Map(botMembers.map((member) => [member.userId, member]))

    return {
      commands: agents.flatMap((agent) => {
        const member = memberByUserId.get(agent.userId)
        const memberUser = member?.user
        if (!memberUser) return []
        return normalizeSlashCommands((agent.config as Record<string, unknown>)?.slashCommands).map(
          (command) => ({
            ...command,
            botId: agent.id,
            botUserId: agent.userId,
            botUsername: memberUser.username,
            botDisplayName: memberUser.displayName ?? memberUser.username ?? null,
          }),
        )
      }),
    }
  }
  return {
    resolveServerId,
    requireServerChannel,
    emitChannelEventToServerMembers,
    getAccessStatus,
    publicAccessStatus,
    getSlashCommandsForChannel,
    getSlashCommandsForServerMembers,
  }
}
