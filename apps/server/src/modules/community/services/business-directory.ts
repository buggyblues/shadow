import { eq, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import type { AppContainer } from '../../../bootstrap/services'
import { agentListings, agents, users } from '../../../db/schema'
import { resolveAvatarUrl } from '../../../lib/avatar-url'
import { marketplaceProducts, marketplaceShops } from '../../commerce/marketplace'
import { directory } from './discovery-directory'

// Every card is an entry into a catalog. Orders and quotes still resolve
// live permissions and prices on their own request.
export async function businessDirectory(
  container: AppContainer,
  input: { q?: string; limit: number },
) {
  const { limit } = input
  const q = input.q && input.q.length >= 2 ? input.q : undefined
  const [list, shopRows, spaces, botPage] = await Promise.all([
    marketplaceProducts(container, { limit, q, offset: 0 }),
    marketplaceShops(container, { limit, q }),
    directory(container, { limit, q, type: 'servers', offset: 0 }),
    publicBots(container, q, limit),
  ])
  return {
    bots: botPage.items,
    products: list.products,
    shops: shopRows.items,
    communities: spaces.items.map(({ data, heatScore }) => ({ ...data, heatScore })),
    totals: {
      bots: botPage.total,
      products: list.total,
      shops: shopRows.total,
      communities: spaces.total,
    },
  }
}

async function publicBots(container: AppContainer, keyword: string | undefined, limit: number) {
  const db = container.resolve('db'),
    media = container.resolve('mediaService')
  const bot = alias(users, 'bot')
  const l = agentListings
  const rows = await db
    .select({
      id: l.id,
      title: l.title,
      description: l.description,
      skills: l.skills,
      tags: l.tags,
      deviceTier: l.deviceTier,
      osType: l.osType,
      baseDailyRate: l.baseDailyRate,
      messageFee: l.messageFee,
      depositAmount: l.depositAmount,
      rentalCount: l.rentalCount,
      viewCount: l.viewCount,
      totalOnlineSeconds: agents.totalOnlineSeconds,
      bot: {
        id: bot.id,
        username: bot.username,
        displayName: bot.displayName,
        avatarUrl: bot.avatarUrl,
      },
      owner: {
        id: users.id,
        username: users.username,
        displayName: users.displayName,
        avatarUrl: users.avatarUrl,
      },
      count: sql<number>`count(*) over ()::int`,
    })
    .from(l)
    .innerJoin(agents, eq(agents.id, l.botId))
    .innerJoin(users, eq(users.id, l.ownerId))
    .innerJoin(bot, eq(bot.id, agents.userId))
    .where(container.resolve('agentListingDao').available({ keyword }))
    .orderBy(sql`${l.rentalCount}::bigint *10+${l.viewCount} desc`, l.id)
    .limit(limit)
  return {
    items: rows.map(({ count: _count, bot, owner, ...row }) => ({
      ...row,
      bot: { ...bot, avatarUrl: resolveAvatarUrl(media, bot.avatarUrl) },
      owner: { ...owner, avatarUrl: resolveAvatarUrl(media, owner.avatarUrl) },
    })),
    total: rows[0]?.count ?? 0,
  }
}
