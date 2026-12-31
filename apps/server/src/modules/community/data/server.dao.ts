import { admitSpaceBots } from '../bot-membership'
import { readableSpaceChannel } from '../../messaging/channel-visibility'
import { publicBotMetadata } from '../../agents/public-profile'
import { generateInviteCode } from '@shadowob/shared'
import { getTableColumns, and, asc, desc, eq, inArray, sql } from 'drizzle-orm'
import type { Database, DatabaseTransaction } from '../../../db'
import { grantSpaceMembership, revokeSpaceMembership } from './space-membership'
import {
  agents,
  members,
  servers,
  users,
  channelMembers,
  serverJoinRequests,
} from '../../../db/schema'
import { channels } from '../../../db/schema/channels'

export class ServerDao {
  constructor(private deps: { db: Database }) {}

  private get db() {
    return this.deps.db
  }

  async findById(id: string) {
    const result = await this.db.select().from(servers).where(eq(servers.id, id)).limit(1)
    return result[0] ?? null
  }

  async findBySlug(slug: string) {
    const result = await this.db.select().from(servers).where(eq(servers.slug, slug)).limit(1)
    return result[0] ?? null
  }

  async findByInviteCode(inviteCode: string) {
    const result = await this.db
      .select()
      .from(servers)
      .where(eq(servers.inviteCode, inviteCode))
      .limit(1)
    return result[0] ?? null
  }

  async findFirstPrivateOwnedByUserId(userId: string, tx?: DatabaseTransaction) {
    const result = await (tx ?? this.db)
      .select()
      .from(servers)
      .where(and(eq(servers.ownerId, userId), eq(servers.isPublic, false)))
      .orderBy(asc(servers.createdAt), asc(servers.id))
      .limit(1)
    return result[0] ?? null
  }

  async findByUserId(userId: string) {
    // Count only rooms the member can actually open. Keep the membership,
    // role and totals in the same snapshot, including during a concurrent kick.
    const memberCount = this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(members)
      .where(eq(members.serverId, servers.id))
    const channelCount = this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(channels)
      .leftJoin(
        channelMembers,
        and(eq(channelMembers.channelId, channels.id), eq(channelMembers.userId, userId)),
      )
      .where(and(eq(channels.serverId, servers.id), readableSpaceChannel()))
    const { inviteCode: _secret, ...fields } = getTableColumns(servers)
    return this.db
      .select({
        server: {
          ...fields,
          memberCount: sql<number>`(${memberCount})`,
          channelCount: sql<number>`(${channelCount})`,
        },
        member: members,
      })
      .from(members)
      .innerJoin(servers, eq(members.serverId, servers.id))
      .where(eq(members.userId, userId))
      .orderBy(asc(members.joinedAt), asc(servers.id))
  }

  async create(
    data: {
      name: string
      ownerId: string
      iconUrl?: string
      bannerUrl?: string
      description?: string
      slug?: string | null
      isPublic?: boolean
    },
    tx?: DatabaseTransaction,
  ) {
    const inviteCode = generateInviteCode()
    const result = await (tx ?? this.db)
      .insert(servers)
      .values({
        name: data.name,
        ownerId: data.ownerId,
        iconUrl: data.iconUrl,
        bannerUrl: data.bannerUrl,
        description: data.description,
        slug: data.slug ?? undefined,
        isPublic: data.isPublic ?? false,
        inviteCode,
      })
      .returning()
    return result[0]
  }

  async createWithOwner(
    data: Parameters<ServerDao['create']>[0],
    personal = false,
    transaction?: DatabaseTransaction,
  ) {
    const create = async (tx: DatabaseTransaction) => {
      if (personal) {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${'personal-space:' + data.ownerId},0))`,
        )
        const existing = await this.findFirstPrivateOwnedByUserId(data.ownerId, tx)
        if (existing) return existing
      }
      const server = await this.create(data, tx)
      if (!server) throw new Error('Failed to create Space')
      await tx.insert(members).values({ serverId: server.id, userId: data.ownerId, role: 'owner' })
      const [channel] = await tx
        .insert(channels)
        .values({ name: 'general', serverId: server.id, type: 'text', topic: 'General discussion' })
        .returning({ id: channels.id })
      if (!channel) throw new Error('Failed to create default channel')
      await tx.insert(channelMembers).values({ channelId: channel.id, userId: data.ownerId })
      return server
    }
    return transaction ? create(transaction) : this.db.transaction(create)
  }

  async join(
    serverId: string,
    userId: string,
    access: { kind: 'invite'; code: string } | { kind: 'public' },
  ) {
    return this.db.transaction(async (tx) => {
      const [server] = await tx.select().from(servers).where(eq(servers.id, serverId)).for('share')
      if (!server || (access.kind === 'invite' && access.code !== server.inviteCode))
        throw Object.assign(new Error('Invalid server or invite code'), { status: 404 })
      if (access.kind === 'public' && !server.isPublic)
        throw Object.assign(new Error('Server is not public'), { status: 403 })
      await tx
        .update(serverJoinRequests)
        .set({ status: 'approved', reviewedAt: new Date(), reviewedBy: null })
        .where(
          and(
            eq(serverJoinRequests.serverId, serverId),
            eq(serverJoinRequests.userId, userId),
            eq(serverJoinRequests.status, 'pending'),
          ),
        )
      const granted = await grantSpaceMembership(tx, serverId, userId)
      if (!granted && access.kind === 'invite')
        throw Object.assign(new Error('Already a member of this server'), { status: 409 })
      return server
    })
  }

  async update(
    id: string,
    data: Partial<{
      name: string
      iconUrl: string | null
      bannerUrl: string | null
      description: string | null
      slug: string | null
      isPublic: boolean
      wallpaperType: 'image' | 'html' | null
      wallpaperUrl: string | null
      wallpaperWorkspaceFileId: string | null
      wallpaperInteractive: boolean
      wallpaperUpdatedAt: Date | null
      desktopLayout: Record<string, unknown>
    }>,
  ) {
    const result = await this.db
      .update(servers)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(servers.id, id))
      .returning()
    return result[0] ?? null
  }

  async delete(id: string) {
    await this.db.delete(servers).where(eq(servers.id, id))
  }

  async installBots(serverId: string, requesterId: string, botIds: string[]) {
    return this.db.transaction(async (tx) => {
      const [member] = await tx
        .select({ userId: members.userId })
        .from(members)
        .where(and(eq(members.serverId, serverId), eq(members.userId, requesterId)))
        .for('share')
      if (!member) throw Object.assign(new Error('Not a member of this server'), { status: 403 })
      const { added, failed } = await admitSpaceBots(tx, serverId, requesterId, { botIds })
      return { added, failed }
    })
  }

  async humanMemberIds(serverId: string) {
    const rows = await this.db
      .select({ id: members.userId })
      .from(members)
      .innerJoin(users, eq(users.id, members.userId))
      .where(and(eq(members.serverId, serverId), eq(users.isBot, false)))
    return rows.map((row) => row.id)
  }

  async addMember(serverId: string, userId: string, role: 'owner' | 'admin' | 'member' = 'member') {
    const [created] = await this.db
      .insert(members)
      .values({ serverId, userId, role })
      .onConflictDoNothing({ target: [members.serverId, members.userId] })
      .returning()
    return created ?? this.getMember(serverId, userId)
  }

  async removeMember(serverId: string, userId: string, tx?: DatabaseTransaction) {
    return tx
      ? revokeSpaceMembership(tx, serverId, userId)
      : this.db.transaction((t) => revokeSpaceMembership(t, serverId, userId))
  }

  async getMember(serverId: string, userId: string, tx?: DatabaseTransaction) {
    const query = (tx ?? this.db)
      .select({ ...getTableColumns(members), isBot: users.isBot })
      .from(members)
      .innerJoin(users, eq(users.id, members.userId))
      .where(and(eq(members.serverId, serverId), eq(members.userId, userId)))
      .limit(1)
    const result = await (tx ? query.for('share', { of: members }) : query)
    return result[0] ?? null
  }

  async getMembers(serverId: string) {
    const rows = await this.db
      .select({
        member: members,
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
      .from(members)
      .leftJoin(users, eq(members.userId, users.id))
      .leftJoin(agents, eq(agents.userId, users.id))
      .where(eq(members.serverId, serverId))

    return rows.map((r) => ({
      ...r.member,
      user: r.user,
      bot: r.bot?.id ? { ...r.bot, config: publicBotMetadata(r.bot.config) } : null,
    }))
  }

  async findAll(limit = 50, offset = 0) {
    return this.db
      .select()
      .from(servers)
      .orderBy(desc(servers.createdAt), desc(servers.id))
      .limit(limit)
      .offset(offset)
  }

  async updateMember(
    serverId: string,
    userId: string,
    data: Partial<{ role: 'owner' | 'admin' | 'member'; nickname: string | null }>,
  ) {
    const result = await this.db
      .update(members)
      .set(data)
      .where(and(eq(members.serverId, serverId), eq(members.userId, userId)))
      .returning()
    return result[0] ?? null
  }

  async regenerateInviteCode(id: string) {
    const inviteCode = generateInviteCode()
    const result = await this.db
      .update(servers)
      .set({ inviteCode, updatedAt: new Date() })
      .where(eq(servers.id, id))
      .returning()
    return result[0] ?? null
  }

  async findPublic(limit = 50, offset = 0) {
    const results = await this.db
      .select()
      .from(servers)
      .where(eq(servers.isPublic, true))
      .limit(limit)
      .offset(offset)

    const serverIds = results.map((r) => r.id)
    if (serverIds.length === 0) {
      return []
    }

    // Get member counts per server
    const countRows = await this.db
      .select({
        serverId: members.serverId,
        count: sql<number>`count(*)::int`.as('count'),
      })
      .from(members)
      .where(inArray(members.serverId, serverIds))
      .groupBy(members.serverId)

    const memberCounts: Record<string, number> = {}
    for (const row of countRows) {
      memberCounts[row.serverId] = row.count
    }

    // Fetch top 5 member avatars per server
    const memberAvatars: Record<string, { id: string; avatarUrl: string | null }[]> = {}
    const avatarRows = await this.db
      .select({
        serverId: members.serverId,
        userId: users.id,
        avatarUrl: users.avatarUrl,
      })
      .from(members)
      .leftJoin(users, eq(members.userId, users.id))
      .where(inArray(members.serverId, serverIds))

    for (const row of avatarRows) {
      if (!row.userId) continue
      if (!memberAvatars[row.serverId]) {
        memberAvatars[row.serverId] = []
      }
      if (memberAvatars[row.serverId]!.length < 5) {
        memberAvatars[row.serverId]!.push({ id: row.userId, avatarUrl: row.avatarUrl })
      }
    }

    return results.map((r) => ({
      ...r,
      memberCount: memberCounts[r.id] ?? 0,
      memberAvatars: memberAvatars[r.id] ?? [],
    }))
  }
}
