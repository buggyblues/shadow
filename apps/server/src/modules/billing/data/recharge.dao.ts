import { and, desc, eq, sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import { paymentOrders } from '../../../db/schema'

// All payment read surfaces use the same public projection. The provider
// references remain available to settlement workers inside their transactions.
export const paymentFields = {
  id: paymentOrders.id,
  status: paymentOrders.status,
  orderNo: paymentOrders.orderNo,
  shrimpCoinAmount: paymentOrders.shrimpCoinAmount,
  usdAmount: paymentOrders.usdAmount,
  localCurrency: paymentOrders.localCurrency,
  userId: paymentOrders.userId,
  localCurrencyAmount: paymentOrders.localCurrencyAmount,
  refundedAmount: paymentOrders.refundedAmount,
  chargebackAmount: paymentOrders.chargebackAmount,
  reversedCoins: paymentOrders.reversedCoins,
  heldCoins: paymentOrders.heldCoins,
  unrecoveredCoins: paymentOrders.unrecoveredCoins,
  paidAt: paymentOrders.paidAt,
  createdAt: paymentOrders.createdAt,
  updatedAt: paymentOrders.updatedAt,
  requiresAction: paymentOrders.requiresAction,
  actionType: paymentOrders.actionType,
  cancelledAt: paymentOrders.cancelledAt,
  failedAt: paymentOrders.failedAt,
}

export class RechargeDao {
  constructor(private deps: { db: Database }) {}
  private get db() {
    return this.deps.db
  }

  async findOwnedIntent(userId: string, paymentIntentId: string) {
    const [order] = await this.db
      .select(paymentFields)
      .from(paymentOrders)
      .where(
        and(
          eq(paymentOrders.userId, userId),
          eq(paymentOrders.stripePaymentIntentId, paymentIntentId),
        ),
      )
      .limit(1)
    return order ?? null
  }

  async getHistory(userId: string, limit = 20, offset = 0) {
    return this.db
      .select(paymentFields)
      .from(paymentOrders)
      .where(eq(paymentOrders.userId, userId))
      .orderBy(desc(paymentOrders.createdAt), desc(paymentOrders.id))
      .limit(limit)
      .offset(offset)
  }

  async countByUserId(userId: string) {
    const r = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(paymentOrders)
      .where(eq(paymentOrders.userId, userId))
    return r[0]?.count ?? 0
  }
}
