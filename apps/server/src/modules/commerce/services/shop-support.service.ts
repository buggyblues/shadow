import { and, eq, inArray, notInArray, sql } from 'drizzle-orm'
import type { Database, DatabaseTransaction } from '../../../db'
import {
  agents,
  channelMembers,
  channels,
  members,
  products,
  servers,
  shops,
  users,
} from '../../../db/schema'
import { apiError } from '../../../lib/api-error'
import { canBotJoinServer } from '../../agents/services/bot-access'
import type { ShopDao } from '../data/shop.dao'

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i

async function eligibleBot(tx: DatabaseTransaction, serverId: string, id: unknown) {
  if (typeof id !== 'string' || !uuid.test(id)) return null
  const [row] = await tx
    .select({
      id: agents.userId,
      config: agents.config,
      username: users.username,
      status: agents.status,
    })
    .from(agents)
    .innerJoin(users, eq(users.id, agents.userId))
    .innerJoin(members, and(eq(members.userId, agents.userId), eq(members.serverId, serverId)))
    .where(and(eq(agents.userId, id), eq(users.isBot, true)))
    .for('share')
  return row && canBotJoinServer(row.config, serverId) ? row : null
}

async function lockShop(tx: DatabaseTransaction, serverId: string, shopId: string, write = false) {
  const [shop] = await tx
    .select()
    .from(shops)
    .where(and(eq(shops.id, shopId), eq(shops.serverId, serverId), eq(shops.scopeKind, 'server')))
    .for(write ? 'update' : 'share')
  if (!shop) throw apiError('SHOP_NOT_FOUND', 404)
  return shop
}

export class ShopSupport {
  constructor(private deps: { db: Database }) {}

  /** Both settings routes must authorize the same actor and revoke the outgoing
   * Bot before the new assignment becomes visible to a support request. */
  async update(
    serverId: string,
    shopId: string,
    userId: string,
    data: Parameters<ShopDao['update']>[1],
  ) {
    return this.deps.db.transaction(async (tx) => {
      const shop = await lockShop(tx, serverId, shopId, true)
      const [manager] = await tx
        .select({ role: members.role })
        .from(members)
        .where(and(eq(members.serverId, serverId), eq(members.userId, userId)))
        .for('share')
      if (!manager || manager.role === 'member') throw apiError('SHOP_MANAGE_FORBIDDEN', 403)
      const settings = { ...shop.settings, ...data.settings }
      if (data.settings && Object.hasOwn(data.settings, 'supportBotUserId')) {
        const id = settings.supportBotUserId
        if (id !== null && !(await eligibleBot(tx, serverId, id)))
          throw apiError('INVALID_SUPPORT_BOT', 400)
        if (id !== shop.settings?.supportBotUserId) {
          await tx.execute(sql`
            DELETE FROM channel_members cm USING channels c,servers s
            WHERE c.is_shop_support AND c.id=cm.channel_id AND s.id=c.server_id
              AND c.server_id=${serverId} AND cm.user_id<>s.owner_id AND cm.user_id IS DISTINCT FROM c.support_user_id
          `)
        }
      }
      const [updated] = await tx
        .update(shops)
        .set({ ...data, settings, updatedAt: new Date() })
        .where(eq(shops.id, shopId))
        .returning()
      return updated!
    })
  }

  async recipients(channelId: string, participants: string[]) {
    const rows = await this.deps.db
      .select({ id: channelMembers.userId })
      .from(channelMembers)
      .where(
        and(eq(channelMembers.channelId, channelId), inArray(channelMembers.userId, participants)),
      )
    return rows.map((r) => r.id)
  }

  async open(serverId: string, shopId: string, userId: string, productId?: string) {
    return this.deps.db.transaction(async (tx) => {
      const shop = await lockShop(tx, serverId, shopId)
      if (shop.status !== 'active') throw apiError('SHOP_NOT_FOUND', 404)
      const [owner] = await tx
        .select({ id: users.id, username: users.username })
        .from(servers)
        .innerJoin(users, eq(servers.ownerId, users.id))
        .where(eq(servers.id, serverId))
        .for('share')
      if (!owner) throw apiError('SHOP_OWNER_NOT_FOUND', 422)
      const [customer] = await tx
        .select({ id: members.userId, role: members.role })
        .from(members)
        .where(and(eq(members.serverId, serverId), eq(members.userId, userId)))
        .for('share')
      if (!customer) throw apiError('SERVER_MEMBERSHIP_REQUIRED', 403)
      if (shop.visibility === 'private' && customer.role === 'member')
        throw apiError('SHOP_NOT_FOUND', 404)
      if (productId) {
        const [product] = await tx
          .select({ id: products.id })
          .from(products)
          .where(and(eq(products.id, productId), eq(products.shopId, shop.id)))
          .for('share')
        if (!product) throw apiError('PRODUCT_NOT_FOUND', 404)
      }
      const bot = await eligibleBot(tx, serverId, shop.settings?.supportBotUserId)
      // The partial unique key also handles simultaneous first tickets.
      const [channel] = await tx
        .insert(channels)
        .values({
          serverId,
          kind: 'server',
          type: 'text',
          isPrivate: true,
          isShopSupport: true,
          supportUserId: userId,
          name: 'shop-support-' + userId,
          topic: 'Shop customer support ticket',
        })
        .onConflictDoUpdate({
          target: [channels.serverId, channels.supportUserId],
          targetWhere: sql`support_user_id IS NOT NULL`,
          set: { isArchived: false, archivedAt: null, archivedBy: null, updatedAt: new Date() },
        })
        .returning()
      if (!channel) throw apiError('SUPPORT_CHANNEL_UNAVAILABLE', 409)
      // Admin access is evaluated live. Never persist a grant for a former moderator.
      const participants = [...new Set([owner.id, userId, ...(bot ? [bot.id] : [])])]
      await tx
        .delete(channelMembers)
        .where(
          and(
            eq(channelMembers.channelId, channel.id),
            notInArray(channelMembers.userId, participants),
          ),
        )
      await tx
        .insert(channelMembers)
        .values(participants.map((userId) => ({ channelId: channel.id, userId })))
        .onConflictDoNothing()
      return { channel, participants, owner, bot }
    })
  }
}
