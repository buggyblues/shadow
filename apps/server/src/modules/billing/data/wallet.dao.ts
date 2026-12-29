import { apiError } from '../../../lib/api-error'
import { and, count, desc, eq, inArray, sql } from 'drizzle-orm'
import type { Database, DatabaseTransaction } from '../../../db'
import {
  entitlements,
  orderItems,
  orders,
  servers,
  shops,
  users,
  wallets,
  walletTransactions,
} from '../../../db/schema'

export type WalletTransactionAudience = 'ledger' | 'consumer'
export type WalletTransactionDirection = 'all' | 'income' | 'expense'

function walletTransactionWhere(input: {
  walletId: string
  audience: WalletTransactionAudience
  direction: WalletTransactionDirection
}) {
  const filters = [eq(walletTransactions.walletId, input.walletId)]
  if (input.audience === 'consumer') {
    filters.push(
      sql`(${walletTransactions.referenceType} is null or ${walletTransactions.referenceType} <> 'model_proxy')`,
    )
  }
  if (input.direction === 'income') {
    filters.push(sql`${walletTransactions.amount} > 0`)
  } else if (input.direction === 'expense') {
    filters.push(sql`${walletTransactions.amount} < 0`)
  }
  return and(...filters)
}

export class WalletDao {
  constructor(private deps: { db: Database }) {}
  private get db() {
    return this.deps.db
  }

  async findByUserId(userId: string, db: Database | DatabaseTransaction = this.db) {
    const [wallet] = await db.select().from(wallets).where(eq(wallets.userId, userId)).limit(1)
    return wallet ?? null
  }

  async getOrCreate(userId: string, db: Database | DatabaseTransaction = this.db) {
    const current = await this.findByUserId(userId, db)
    if (current) return current
    // Use the caller's transaction for both creation and the retry after a
    // concurrent insert wins. Rollback must also remove a newly created wallet.
    const [created] = await db
      .insert(wallets)
      .values({ userId })
      .onConflictDoNothing({ target: wallets.userId })
      .returning()
    const wallet = created ?? (await this.findByUserId(userId, db))
    if (!wallet) throw apiError('WALLET_UNAVAILABLE', 503)
    return wallet
  }

  async getTransactions(
    walletId: string,
    limit = 50,
    offset = 0,
    opts?: {
      audience?: WalletTransactionAudience
      direction?: WalletTransactionDirection
    },
  ) {
    const audience = opts?.audience ?? 'ledger'
    const direction = opts?.direction ?? 'all'
    // Two subqueries in one statement keep the page and the total on one
    // snapshot. Starting from the count preserves it even past the last page.
    const filter = walletTransactionWhere({ walletId, audience, direction })
    const totals = this.db
      .select({ total: count().as('total') })
      .from(walletTransactions)
      .where(filter)
      .as('totals')
    const page = this.db
      .select()
      .from(walletTransactions)
      .where(filter)
      .orderBy(desc(walletTransactions.createdAt), desc(walletTransactions.id))
      .limit(limit)
      .offset(offset)
      .as('page')
    const rows = await this.db
      .select()
      .from(totals)
      .leftJoin(page, sql`true`)
      .orderBy(desc(page.createdAt), desc(page.id))
    const total = rows[0]?.totals.total ?? 0
    const items = rows.flatMap((row) => (row.page?.id ? [row.page] : []))
    const next = offset + items.length
    return { items, total, nextOffset: next < total ? next : null }
  }

  async getOrderSummaries(orderIds: string[]) {
    if (orderIds.length === 0) return []
    return this.db
      .select({
        id: orders.id,
        orderNo: orders.orderNo,
        status: orders.status,
        entitlementId: entitlements.id,
        totalAmount: orders.totalAmount,
        currency: orders.currency,
        shopId: shops.id,
        shopName: shops.name,
        shopScopeKind: shops.scopeKind,
        shopOwnerUserId: shops.ownerUserId,
        shopServerId: shops.serverId,
        shopServerSlug: servers.slug,
        buyerId: users.id,
        buyerUsername: users.username,
        buyerDisplayName: users.displayName,
        buyerAvatarUrl: users.avatarUrl,
        productName: orderItems.productName,
      })
      .from(orders)
      .leftJoin(orderItems, eq(orderItems.orderId, orders.id))
      .leftJoin(entitlements, eq(entitlements.orderId, orders.id))
      .leftJoin(shops, eq(shops.id, orders.shopId))
      .leftJoin(servers, eq(servers.id, shops.serverId))
      .leftJoin(users, eq(users.id, orders.buyerId))
      .where(inArray(orders.id, orderIds))
  }
}
