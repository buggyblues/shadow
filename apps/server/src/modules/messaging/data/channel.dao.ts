import { and, desc, eq, getTableColumns, inArray, like, or, sql } from 'drizzle-orm'
import type { Database, DatabaseTransaction } from '../../../db'
import { agents, channelMembers, channels, members, users } from '../../../db/schema'
import { inSpace, visibleChannelTopic } from '../channel-visibility'
import { directUnreadCount } from './conversation-unread'
import { readableConversationIds, readableDirect } from './conversation-visibility'

export function normalizeDirectPair(userAId: string, userBId: string) {
  const sorted = [userAId, userBId].sort()
  const a = sorted[0]!
  const b = sorted[1]!
  return { userAId: a, userBId: b, pairKey: `${a}:${b}` }
}

export class ChannelDao {
  constructor(private deps: { db: Database }) {}

  private get db() {
    return this.deps.db
  }

  async findById(id: string, tx?: DatabaseTransaction) {
    const query = (tx ?? this.db)
      .select()
      .from(channels)
      .where(and(eq(channels.id, id), visibleChannelTopic()))
      .limit(1)
    const result = await (tx ? query.for('no key update') : query)
    return result[0] ?? null
  }

  async findByServerId(serverId: string, limit?: number, offset = 0, tx?: DatabaseTransaction) {
    const query = (tx ?? this.db)
      .select()
      .from(channels)
      .where(inSpace(serverId))
      .orderBy(channels.position, channels.id)
    return limit === undefined ? query : query.limit(limit).offset(offset)
  }

  async countInSpace(serverId: string) {
    const [result] = await this.db
      .select({ total: sql<number>`count(*)::int` })
      .from(channels)
      .where(inSpace(serverId))
    return result?.total ?? 0
  }

  async findDirectByPair(userAId: string, userBId: string) {
    const pair = normalizeDirectPair(userAId, userBId)
    const result = await this.db
      .select()
      .from(channels)
      .where(and(eq(channels.kind, 'dm'), eq(channels.dmPairKey, pair.pairKey)))
      .limit(1)
    return result[0] ?? null
  }

  async createDirectChannel(input: { userAId: string; userBId: string; pairKey: string }) {
    return this.db.transaction(async (tx) => {
      const result = await tx
        .insert(channels)
        .values({
          kind: 'dm',
          name: 'Direct Message',
          type: 'text',
          serverId: null,
          dmUserAId: input.userAId,
          dmUserBId: input.userBId,
          dmPairKey: input.pairKey,
          isPrivate: true,
          lastMessageAt: new Date(),
        })
        .onConflictDoNothing()
        .returning()
      const channel = result[0]
      if (channel)
        await tx
          .insert(channelMembers)
          .values(
            [input.userAId, input.userBId].map((userId) => ({ channelId: channel.id, userId })),
          )
          .onConflictDoNothing()
      return channel ?? null
    })
  }

  async visibleChannelIds(userId: string, serverId?: string) {
    const rows = await readableConversationIds(this.db, userId, serverId)
    return rows.map((row) => row.id)
  }

  async findDirectChannelsForUser(userId: string) {
    const rows = await this.db
      .select({ ...getTableColumns(channels), unreadCount: directUnreadCount(userId) })
      .from(channels)
      .where(readableDirect(this.db, userId))
      .orderBy(desc(channels.lastMessageAt), desc(channels.createdAt))

    if (rows.length === 0) return []
    const otherIds = rows
      .map((channel) => (channel.dmUserAId === userId ? channel.dmUserBId : channel.dmUserAId))
      .filter((id): id is string => Boolean(id))
    const otherUsers = otherIds.length
      ? await this.db
          .select({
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
          })
          .from(users)
          .leftJoin(agents, eq(agents.userId, users.id))
          .where(inArray(users.id, [...new Set(otherIds)]))
      : []
    const userMap = new Map(otherUsers.map((user) => [user.id, user]))

    return rows.map((channel) => {
      const otherId = channel.dmUserAId === userId ? channel.dmUserBId : channel.dmUserAId
      return { ...channel, otherUser: otherId ? (userMap.get(otherId) ?? null) : null }
    })
  }

  async findDirectPeer(channelId: string, viewerUserId: string) {
    const channel = await this.findById(channelId)
    if (!channel || channel.kind !== 'dm') return null
    if (channel.dmUserAId !== viewerUserId && channel.dmUserBId !== viewerUserId) return null
    const peerId = channel.dmUserAId === viewerUserId ? channel.dmUserBId : channel.dmUserAId
    if (!peerId) return null
    const result = await this.db
      .select({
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
      })
      .from(users)
      .leftJoin(agents, eq(agents.userId, users.id))
      .where(eq(users.id, peerId))
      .limit(1)
    return result[0] ?? null
  }

  /** Update the last message timestamp for a channel */
  async updateLastMessageAt(id: string, db: Database | DatabaseTransaction = this.db) {
    const result = await db
      .update(channels)
      .set({ lastMessageAt: new Date() })
      .where(and(eq(channels.id, id), visibleChannelTopic()))
      .returning()
    return result[0] ?? null
  }

  /** Find channels in a server whose name starts with the given prefix (for dedup). */
  async findByServerIdAndNamePrefix(serverId: string, namePrefix: string) {
    return this.db
      .select({ name: channels.name })
      .from(channels)
      .where(and(inSpace(serverId), like(channels.name, `${namePrefix}%`)))
  }

  async createForMember(data: Parameters<ChannelDao['create']>[0], userId: string) {
    return this.db.transaction(async (tx) => {
      const [member] = await tx
        .select({ id: members.id })
        .from(members)
        .where(and(eq(members.userId, userId), eq(members.serverId, data.serverId)))
        .for('share')
      if (!member) throw Object.assign(new Error('Not a member of this server'), { status: 403 })
      const channel = await this.create(data, tx)
      if (!channel) throw new Error('Failed to create channel')
      await tx.insert(channelMembers).values({ channelId: channel.id, userId })
      return channel
    })
  }

  async create(
    data: {
      name: string
      serverId: string
      type?: 'text' | 'voice' | 'announcement'
      topic?: string
      isPrivate?: boolean
      lastMessageAt?: Date
    },
    tx?: DatabaseTransaction,
  ) {
    const result = await (tx ?? this.db)
      .insert(channels)
      .values({
        kind: 'server',
        name: data.name,
        serverId: data.serverId,
        type: data.type ?? 'text',
        topic: data.topic,
        isPrivate: data.isPrivate ?? false,
        lastMessageAt: data.lastMessageAt,
      })
      .returning()
    return result[0]
  }

  async update(
    id: string,
    data: Partial<{
      name: string
      type: 'text' | 'voice' | 'announcement'
      topic: string | null
      position: number
      isPrivate: boolean
    }>,
  ) {
    const result = await this.db
      .update(channels)
      .set({ ...data, updatedAt: new Date() })
      .where(and(eq(channels.id, id), visibleChannelTopic()))
      .returning()
    return result[0] ?? null
  }

  async delete(id: string) {
    await this.db.delete(channels).where(and(eq(channels.id, id), visibleChannelTopic()))
  }

  async updatePositions(serverId: string, positions: { id: string; position: number }[]) {
    if (new Set(positions.map((p) => p.id)).size !== positions.length)
      throw Object.assign(new Error('Duplicate channel id'), { status: 400 })
    await this.db.transaction(async (tx) => {
      for (const pos of [...positions].sort((a, b) => a.id.localeCompare(b.id))) {
        const [updated] = await tx
          .update(channels)
          .set({ position: pos.position, updatedAt: new Date() })
          .where(and(eq(channels.id, pos.id), inSpace(serverId)))
          .returning({ id: channels.id })
        if (!updated)
          throw Object.assign(new Error('Channel not found in this server'), { status: 404 })
      }
    })
  }

  async findArchivedByServerId(serverId: string) {
    return this.db
      .select()
      .from(channels)
      .where(and(inSpace(serverId), eq(channels.isArchived, true)))
      .orderBy(desc(channels.archivedAt))
  }

  async archive(id: string, archivedBy: string) {
    const result = await this.db
      .update(channels)
      .set({
        isArchived: true,
        archivedAt: new Date(),
        archivedBy,
        updatedAt: new Date(),
      })
      .where(and(eq(channels.id, id), visibleChannelTopic()))
      .returning()
    return result[0] ?? null
  }

  async unarchive(id: string) {
    const result = await this.db
      .update(channels)
      .set({
        isArchived: false,
        archivedAt: null,
        archivedBy: null,
        updatedAt: new Date(),
      })
      .where(and(eq(channels.id, id), visibleChannelTopic()))
      .returning()
    return result[0] ?? null
  }
}
