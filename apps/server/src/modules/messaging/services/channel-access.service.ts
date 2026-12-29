import { channelDecision, directPeer } from '../channel-policy'
import type { DatabaseTransaction } from '../../../db'
import { apiError } from '../../../lib/api-error'
import type { FriendshipDao } from '../../social/data/friendship.dao'
import type { ChannelDao } from '../data/channel.dao'
import type { ChannelMemberDao } from '../data/channel-member.dao'
import type { ServerDao } from '../../community/data/server.dao'

type ChannelRecord = NonNullable<Awaited<ReturnType<ChannelDao['findById']>>>
type ServerMemberRecord = Awaited<ReturnType<ServerDao['getMember']>>
type ChannelMemberRecord = Awaited<ReturnType<ChannelMemberDao['get']>>

export type ChannelAccess = {
  ok: boolean
  status?: 403 | 404
  error?: string
  channel?: ChannelRecord
  serverMember?: ServerMemberRecord | null
  channelMember?: ChannelMemberRecord | null
  canManage: boolean
  canAccess: boolean
  kind?: 'server' | 'dm'
}

export class ChannelAccessService {
  constructor(
    private deps: {
      channelDao: ChannelDao
      friendshipDao: Pick<FriendshipDao, 'isBlocked'>
      serverDao: ServerDao
      channelMemberDao: ChannelMemberDao
    },
  ) {}

  async lookup(
    channelId: string,
    userId: string,
    tx?: DatabaseTransaction,
  ): Promise<ChannelAccess> {
    const channel = await this.deps.channelDao.findById(channelId, tx)
    if (!channel || channel.kind === 'project') {
      return {
        ok: false,
        status: 404,
        error: 'Channel not found',
        canManage: false,
        canAccess: false,
      }
    }

    const serverMember =
      channel.kind === 'server' && channel.serverId
        ? await this.deps.serverDao.getMember(channel.serverId, userId, tx)
        : null
    const channelMember = await this.deps.channelMemberDao.get(channelId, userId, tx)
    const peer = directPeer(channel, userId)
    const blocked = peer ? await this.deps.friendshipDao.isBlocked(userId, peer, tx) : false
    const decision = channelDecision(
      channel,
      userId,
      serverMember?.role ?? null,
      !!channelMember,
      blocked,
      serverMember?.isBot,
    )
    return {
      ...decision,
      channel,
      serverMember,
      channelMember,
      canAccess: decision.ok,
      kind: channel.kind,
    }
  }

  async getAccess(channelId: string, userId: string, tx?: DatabaseTransaction) {
    return this.lookup(channelId, userId, tx)
  }

  // Automated delivery can only use an existing conversation. Never join
  // users to a new channel, or post normal chat content to a project feed.
  async assertDelivery(
    tx: DatabaseTransaction,
    channelId: string,
    buyerId: string,
    senderId?: string,
  ) {
    const buyer = await this.getAccess(channelId, buyerId, tx)
    const channel = buyer.channel
    if (
      !buyer.ok ||
      !channel ||
      channel.isArchived ||
      channel.kind === 'project' ||
      channel.type !== 'text' ||
      buyerId === senderId
    )
      throw apiError('DELIVERY_CHANNEL_FORBIDDEN', 403)
    if (!senderId) return channel
    const sender = await this.getAccess(channelId, senderId, tx)
    if (!sender.ok) throw apiError('DELIVERY_CHANNEL_FORBIDDEN', 403)
    return channel
  }

  async assertCanRead(channelId: string, userId: string) {
    const access = await this.getAccess(channelId, userId)
    if (!access.ok || !access.channel) {
      throw Object.assign(new Error(access.error ?? 'Channel access denied'), {
        status: access.status ?? 403,
      })
    }
    return access.channel
  }

  async assertCanSend(channelId: string, userId: string) {
    const channel = await this.assertCanRead(channelId, userId)
    if (channel.isArchived) throw apiError('CHANNEL_ARCHIVED', 409)
    return channel
  }

  async assertCanManage(channelId: string, userId: string) {
    const access = await this.getAccess(channelId, userId)
    if (!access.ok || !access.channel) {
      throw Object.assign(new Error(access.error ?? 'Channel access denied'), {
        status: access.status ?? 403,
      })
    }
    if (!access.canManage) {
      throw Object.assign(new Error('Requires admin role or higher'), { status: 403 })
    }
    return access.channel
  }
}
