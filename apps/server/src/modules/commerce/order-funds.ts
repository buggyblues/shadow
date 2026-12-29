import { and, eq, or, sql } from 'drizzle-orm'
import type { Database } from '../../db'
import {
  commerceFulfillmentRecords,
  entitlementPeriods,
  entitlements,
  orderItems,
  orders,
  products,
  skus,
  wallets,
  walletTransactions,
} from '../../db/schema'
import { apiError } from '../../lib/api-error'
import type { LedgerService } from '../billing/services/ledger.service'
import type { SettlementService } from '../billing/services/settlement.service'
import type { CommunityAssetService } from '../community/services/community-asset.service'
import { belongsToOrder } from './grant-policy'

export type OrderTx = Parameters<Parameters<Database['transaction']>[0]>[0]
type Funds = {
  communityAssetService: CommunityAssetService
  ledgerService: LedgerService
  settlementService: SettlementService
}
type Order = typeof orders.$inferSelect

// Fix the beneficiary and the existing deferred-order fee at checkout.
// Shop transfers cannot redirect a payment that has already been debited.
export async function reserveOrderFunds(
  tx: OrderTx,
  deps: Pick<Funds, 'settlementService'>,
  order: Order,
  sellerUserId: string,
) {
  if (order.totalAmount === 0) return
  await deps.settlementService.createLine(
    {
      sellerUserId,
      shopId: order.shopId,
      sourceType: 'order',
      sourceId: order.id,
      grossAmount: order.totalAmount,
      platformFee: Math.ceil(order.totalAmount / 20),
      deferUntilCompletion: true,
    },
    tx,
  )
}

export async function settleCartOrder(tx: OrderTx, deps: Funds, order: Order) {
  if (order.totalAmount === 0) return
  if (!order.paidAt) throw apiError('ORDER_PAYMENT_REVIEW_REQUIRED', 409)
  await deps.settlementService.completeOrder(tx, order)
}

export async function lockOrderRights(tx: OrderTx, orderId: string) {
  return tx
    .select()
    .from(entitlements)
    .where(belongsToOrder(orderId))
    .orderBy(entitlements.id)
    .for('update')
}

// Caller holds the order row lock. An operator decision, a customer cancellation
// and a seller refund use the same original payment and seller reversal.
// Only the initial purchase consumes inventory. An approved full refund can
// release an unshipped line or an original digital grant, never a renewal.
// The caller owns the order lock and validates the unique debit and refund.
async function restorePurchaseInventory(tx: OrderTx, order: Order) {
  const unshipped = ['paid', 'processing'].includes(order.status) && !order.shippedAt
  const lines = await tx
    .select()
    .from(orderItems)
    .where(
      and(
        eq(orderItems.orderId, order.id),
        or(
          sql`${unshipped}::boolean`,
          sql`exists(select 1 from ${entitlements} g where g.order_id=${orderItems.orderId} and g.product_id=${orderItems.productId})`,
        ),
        sql`not exists(select 1 from ${entitlementPeriods} p where p.order_id=${orderItems.orderId} and p.kind='renewal')`,
      ),
    )
    .orderBy(orderItems.productId, orderItems.skuId)
  for (const item of lines) {
    await tx
      .update(products)
      .set({ salesCount: sql`greatest(0,${products.salesCount}-${item.quantity})` })
      .where(and(eq(products.id, item.productId), eq(products.shopId, order.shopId)))
    if (item.skuId)
      await tx
        .update(skus)
        .set({ stock: sql`${skus.stock}+${item.quantity}`, updatedAt: new Date() })
        .where(and(eq(skus.id, item.skuId), eq(skus.productId, item.productId)))
  }
}

export async function refundPaidOrder(
  tx: OrderTx,
  deps: Funds,
  order: Order,
  amount: number,
  reason: string,
) {
  if (
    !Number.isSafeInteger(amount) ||
    amount < 1 ||
    amount > order.totalAmount ||
    !order.paidAt ||
    ['cancelled', 'refunded'].includes(order.status)
  ) {
    throw apiError('REFUND_AMOUNT_INVALID', 409)
  }
  const history = await tx
    .select({
      type: walletTransactions.type,
      amount: walletTransactions.amount,
      userId: wallets.userId,
      currency: walletTransactions.currency,
    })
    .from(walletTransactions)
    .innerJoin(wallets, eq(wallets.id, walletTransactions.walletId))
    .where(
      and(
        eq(walletTransactions.referenceType, 'order'),
        eq(walletTransactions.referenceId, order.id),
      ),
    )
  if (history.some((row) => row.type === 'refund')) throw apiError('ORDER_ALREADY_REFUNDED', 409)
  if (
    history.filter((row) => row.type === 'purchase').length !== 1 ||
    history.some((row) => row.type === 'settlement') ||
    !history.some(
      (row) =>
        row.type === 'purchase' &&
        row.currency === order.currency &&
        row.userId === order.buyerId &&
        row.amount === -order.totalAmount,
    )
  ) {
    throw apiError('ORDER_PAYMENT_REVIEW_REQUIRED', 409)
  }
  if (amount === order.totalAmount) await restorePurchaseInventory(tx, order)
  await deps.settlementService.reverseOrder(
    {
      orderId: order.id,
      reason,
      refundAmount: amount,
      shopId: order.shopId,
      grossAmount: order.totalAmount,
    },
    tx,
  )
  await deps.ledgerService.credit(
    {
      userId: order.buyerId,
      amount,
      type: 'refund',
      referenceId: order.id,
      referenceType: 'order',
      note: reason,
    },
    tx,
  )
  await reverseDeliveries(tx, deps, order, amount, reason)
  if (amount === order.totalAmount)
    await tx
      .update(orders)
      .set({ status: 'refunded', updatedAt: new Date() })
      .where(eq(orders.id, order.id))
  else if (order.status !== 'completed') {
    // Only single-grant orders reach a partial cancellation. A final
    // decision discharges the remainder to the original merchant.
    await deps.settlementService.completeOrder(tx, order, amount)
    await tx
      .update(orders)
      .set({ status: 'completed', completedAt: new Date(), updatedAt: new Date() })
      .where(eq(orders.id, order.id))
  }
}

async function reverseDeliveries(
  tx: OrderTx,
  deps: Funds,
  order: Order,
  amount: number,
  reason: string,
) {
  const receipts = await tx
    .select()
    .from(commerceFulfillmentRecords)
    .where(
      and(
        eq(commerceFulfillmentRecords.orderId, order.id),
        eq(commerceFulfillmentRecords.status, 'succeeded'),
      ),
    )
    .orderBy(commerceFulfillmentRecords.id)
  for (const receipt of receipts) {
    if (!['community_asset_grant', 'currency'].includes(receipt.resultType)) continue
    const { jobId, resultId } = receipt
    if (!jobId || !resultId || receipt.recipientUserId !== order.buyerId)
      throw apiError('DELIVERY_REVIEW_REQUIRED', 409)
    if (receipt.resultType === 'community_asset_grant') {
      await deps.communityAssetService.reverseDelivery(tx, {
        jobId,
        grantId: resultId,
        orderId: order.id,
        buyerId: order.buyerId,
      })
      continue
    }
    const rewards = await tx
      .select({ amount: walletTransactions.amount })
      .from(walletTransactions)
      .innerJoin(wallets, eq(wallets.id, walletTransactions.walletId))
      .where(
        and(
          eq(wallets.userId, order.buyerId),
          eq(walletTransactions.type, 'reward'),
          eq(walletTransactions.referenceType, 'commerce_fulfillment'),
          eq(walletTransactions.referenceId, jobId),
        ),
      )
    const reward = rewards[0]?.amount
    if (!reward || reward < 0 || rewards.length !== 1 || resultId !== jobId)
      throw apiError('DELIVERY_REWARD_REVIEW_REQUIRED', 409)
    const share = Number((BigInt(reward) * BigInt(amount)) / BigInt(order.totalAmount))
    if (share > 0)
      await deps.ledgerService.debit(
        {
          userId: order.buyerId,
          amount: share,
          type: 'adjustment',
          referenceId: jobId,
          referenceType: 'commerce_reward_reversal',
          note: reason,
        },
        tx,
      )
  }
}

// A right can refund only its own single-item payment. Mixed baskets are
// refunded at order level, never once per grant for the whole basket.
export async function singleGrantOrder(tx: OrderTx, id: string) {
  const grants = await tx
    .select({ id: entitlements.id })
    .from(entitlements)
    .where(belongsToOrder(id))
    .limit(2)
  const lines = await tx
    .select({ id: orderItems.id })
    .from(orderItems)
    .where(eq(orderItems.orderId, id))
    .limit(2)
  if (grants.length !== 1 || lines.length !== 1) throw apiError('ORDER_LEVEL_REFUND_REQUIRED', 409)
}
