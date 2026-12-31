import { and, eq, inArray, sql } from 'drizzle-orm'
import type { DatabaseTransaction } from '../../db'
import { agents, members, servers, shops, commerceOffers } from '../../db/schema'
import { requireEconomyActivity } from '../../security/economy-account'
import { apiError } from '../../lib/api-error'
import { actorUserId, type Actor } from '../../security/actor'

// Hold the authority used for a catalog or order change until commit. Merely
// operating a store does not make a delegate the beneficiary of its sales.
export async function lockMerchant(tx: DatabaseTransaction, actor: Actor, shopId: string) {
  const userId = actorUserId(actor)
  await requireEconomyActivity(tx, userId)
  const [shop] = await tx.select().from(shops).where(eq(shops.id, shopId)).for('share')
  if (!shop || shop.status !== 'active') throw apiError('SHOP_NOT_FOUND', 404)
  if (shop.scopeKind === 'user' && shop.ownerUserId) {
    if (shop.ownerUserId === userId) return shop
    const [agent] = await tx
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.userId, shop.ownerUserId), eq(agents.ownerId, userId)))
      .for('share')
    if (agent) return shop
  }
  if (shop.scopeKind === 'server' && shop.serverId) {
    const [team] = await tx
      .select({ ownerId: servers.ownerId })
      .from(servers)
      .where(eq(servers.id, shop.serverId))
      .for('share')
    if (team?.ownerId === userId) return shop
    const [admin] = await tx
      .select({ id: members.id })
      .from(members)
      .where(
        and(
          eq(members.serverId, shop.serverId),
          eq(members.userId, userId),
          inArray(members.role, ['admin', 'owner']),
        ),
      )
      .for('share')
    if (admin) return shop
  }
  throw apiError('SHOP_MANAGE_FORBIDDEN', 403)
}

// Bind payouts to the current shop principal. The sender on a marketing card
// can change without transferring ownership of the shop or its revenue.
export async function sellerForShop(
  tx: DatabaseTransaction,
  shop: Pick<typeof shops.$inferSelect, 'scopeKind' | 'ownerUserId' | 'serverId'>,
) {
  if (shop.scopeKind === 'server' && shop.serverId) {
    const [team] = await tx
      .select({ owner: servers.ownerId })
      .from(servers)
      .where(eq(servers.id, shop.serverId))
      .for('share')
    if (team?.owner) return team.owner
  }
  if (shop.scopeKind === 'user' && shop.ownerUserId) {
    const owners = await tx
      .select({ owner: agents.ownerId })
      .from(agents)
      .where(eq(agents.userId, shop.ownerUserId))
      .for('share')
    if (owners.length > 1) throw apiError('MERCHANT_REVIEW_REQUIRED', 409)
    return owners[0]?.owner ?? shop.ownerUserId
  }
  throw apiError('SHOP_OWNER_NOT_FOUND', 409)
}

// Read-side counterpart to sellerForShop. Pass only an active human
// beneficiary and (when configured) a sender still owned by that person.
export function eligibleOfferSeller() {
  const o = commerceOffers
  return sql<boolean>`exists(select 1 from users seller
  where seller.id=${o.sellerUserId} and not seller.is_bot
    and seller.economy_status='normal' and seller.suspended_at is null
    and ${o.shopId}=${shops.id} and (
     (${shops.scopeKind}='server' and exists(select from servers owner_space
        where owner_space.id=${shops.serverId} and owner_space.owner_id=seller.id))
     or (${shops.scopeKind}='user' and (
       (seller.id=${shops.ownerUserId} and not exists(select from agents a where a.user_id=${shops.ownerUserId}))
       or (select count(*)=1 and bool_and(a.owner_id=seller.id) from agents a where a.user_id=${shops.ownerUserId})
     )))
    and (${o.sellerBotUserId} is null or exists(
      select from agents a join users b on b.id=a.user_id
      where b.id=${o.sellerBotUserId} and b.is_bot and a.owner_id=seller.id
    )))`
}
