import { spaceChannel } from '../channel-visibility'
import { admitSpaceBots } from '../../community/bot-membership'
import { activeSubscriptions } from './conversation-audience'
import { publicBotMetadata } from '../../agents/public-profile'
import { and, eq, inArray, sql } from 'drizzle-orm'
import type { Database, DatabaseTransaction } from '../../../db'
import {
  agents,
  channelMembers,
  users,
  channels,
  members,
  channelJoinRequests,
} from '../../../db/schema'

export class ChannelMemberDao {
  constructor(private deps: { db: Database }) {}

  private get db() {
    return this.deps.db
  }

  /** Re-read channel and both grants together. Unscoped calls are only used
   * by the trusted Space app reconciler after checking its own grant. */
  async addServerMember(channelId: string, userId: string, inviterId?: string) {
    return this.db.transaction(async (tx) => {
      const [channel] = await tx
        .select()
        .from(channels)
        .where(and(eq(channels.id, channelId), spaceChannel()))
        .for('share')
      if (!channel?.serverId)
        throw Object.assign(new Error('Server channel not found'), { status: 404 })
      if (channel.isShopSupport)
        throw Object.assign(new Error('Shop support manages channel membership'), { status: 403 })
      if (channel.isArchived) throw Object.assign(new Error('Channel is archived'), { status: 409 })
      // A failed channel grant must never leave an implicit Space membership.
      const admission =
        inviterId && inviterId !== userId
          ? await admitSpaceBots(tx, channel.serverId, inviterId, { userId })
          : null
      const grants = await tx
        .select({ userId: members.userId, role: members.role, isBot: users.isBot })
        .from(members)
        .innerJoin(users, eq(users.id, members.userId))
        .where(
          and(
            eq(members.serverId, channel.serverId),
            inArray(members.userId, inviterId ? [inviterId, userId] : [userId]),
          ),
        )
        .orderBy(members.userId)
        .for('share', { of: members })
      const target = grants.find((g) => g.userId === userId)
      if (!target)
        throw Object.assign(new Error('Target user is not a server member'), {
          status: inviterId && inviterId !== userId ? 400 : 403,
        })
      if (inviterId && target.isBot && !admission?.matched)
        throw Object.assign(new Error('Bot installation required'), { status: 403 })
      if (inviterId) {
        const inviter = grants.find((g) => g.userId === inviterId)
        if (
          !inviter ||
          (inviterId === userId
            ? channel.isPrivate
            : inviter.role === 'member' && !(await this.get(channelId, inviterId, tx)))
        )
          throw Object.assign(new Error('Cannot invite to this channel'), { status: 403 })
      }
      await tx
        .update(channelJoinRequests)
        .set({ status: 'approved', reviewedAt: new Date(), reviewedBy: inviterId ?? null })
        .where(
          and(
            eq(channelJoinRequests.channelId, channelId),
            eq(channelJoinRequests.userId, userId),
            eq(channelJoinRequests.status, 'pending'),
          ),
        )
      return this.add(channelId, userId, tx)
    })
  }

  /** Add a user to a channel. Returns the new record or null if already exists. */
  async add(channelId: string, userId: string, tx?: DatabaseTransaction) {
    const result = await (tx ?? this.db)
      .insert(channelMembers)
      .values({ channelId, userId })
      .onConflictDoNothing()
      .returning()
    return result[0] ?? (await this.get(channelId, userId, tx))
  }

  /** Remove a user from a channel. */
  async remove(channelId: string, userId: string, tx?: DatabaseTransaction) {
    await (tx ?? this.db)
      .delete(channelMembers)
      .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.userId, userId)))
  }

  /** Get a single membership record. */
  async get(channelId: string, userId: string, tx?: DatabaseTransaction) {
    const query = (tx ?? this.db)
      .select()
      .from(channelMembers)
      .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.userId, userId)))
      .limit(1)
    const result = await (tx ? query.for('share') : query)
    return result[0] ?? null
  }

  /** Get all channel IDs a user belongs to within a set of channel IDs. */
  async getUserChannelIds(userId: string, channelIds: string[]) {
    if (channelIds.length === 0) return []
    const rows = await this.db
      .select({ channelId: channelMembers.channelId })
      .from(channelMembers)
      .where(and(eq(channelMembers.userId, userId), inArray(channelMembers.channelId, channelIds)))
    return rows.map((r) => r.channelId)
  }

  /** Get all user IDs in a channel. */
  async getMembers(channelId: string) {
    return this.db
      .select({
        id: channelMembers.id,
        channelId: channelMembers.channelId,
        userId: channelMembers.userId,
        joinedAt: channelMembers.joinedAt,
      })
      .from(channelMembers)
      .where(eq(channelMembers.channelId, channelId))
  }

  /** Get channel members with profile data, used by both server and direct channels. */
  async getMembersWithUsers(channelId: string) {
    const rows = await this.db
      .select({
        member: channelMembers,
        user: {
          id: users.id,
          username: users.username,
          displayName: users.displayName,
          avatarUrl: users.avatarUrl,
          status: sql<'online' | 'idle' | 'dnd' | 'offline'>`
            CASE
              WHEN ${users.isBot} THEN
                CASE
                  WHEN ${agents.status} = 'running'
                    AND ${agents.lastHeartbeat} IS NOT NULL
                    AND EXTRACT(EPOCH FROM (NOW() - ${agents.lastHeartbeat})) <= 90
                  THEN 'online'::user_status
                  ELSE 'offline'::user_status
                END
              ELSE ${users.status}
            END
          `.as('status'),
          isBot: users.isBot,
        },
        bot: {
          id: agents.id,
          ownerId: agents.ownerId,
          config: agents.config,
          status: agents.status,
          lastHeartbeat: agents.lastHeartbeat,
          totalOnlineSeconds: agents.totalOnlineSeconds,
        },
      })
      .from(channelMembers)
      .leftJoin(users, eq(channelMembers.userId, users.id))
      .leftJoin(agents, eq(agents.userId, users.id))
      .where(eq(channelMembers.channelId, channelId))

    return rows.map((r) => ({
      ...r.member,
      role: 'member' as const,
      user: r.user,
      bot: r.bot?.id ? { ...r.bot, config: publicBotMetadata(r.bot.config) } : null,
    }))
  }

  listActive(userId: string) {
    return activeSubscriptions(this.db, userId)
  }

  /** Get all channel IDs a user belongs to. */
  async getAllChannelIds(userId: string, tx?: DatabaseTransaction) {
    const rows = await (tx ?? this.db)
      .select({ channelId: channelMembers.channelId })
      .from(channelMembers)
      .where(eq(channelMembers.userId, userId))
    return rows.map((r) => r.channelId)
  }

  /** Remove all members from a channel. */
  async removeAll(channelId: string) {
    await this.db.delete(channelMembers).where(eq(channelMembers.channelId, channelId))
  }
}
