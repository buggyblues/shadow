import { needsExternalReview } from './grant-policy'
import { lockMerchant } from './merchant-policy'
import { eq } from 'drizzle-orm'
import type { OrderDao, OrderPageQuery, OrderScope } from './data/order.dao'
import { orders, orderItems, entitlements } from '../../db/schema'
import { apiError } from '../../lib/api-error'
import { actorUserId, type Actor } from '../../security/actor'
import {
  cartOrder,
  type CartPurchase,
  type OrderServices,
  type ShippingAddress,
} from './cart-order'
import { lockOrderRights, refundPaidOrder, settleCartOrder } from './order-funds'

type OrderCommand =
  | { kind: 'buyer'; actor: Actor; status: 'completed' | 'cancelled' }
  | {
      kind: 'merchant'
      actor: Actor
      shopId: string
      status: 'processing' | 'shipped' | 'delivered' | 'completed' | 'cancelled' | 'refunded'
      trackingNo?: string
      sellerNote?: string
    }

const ORDER_STATE_TRANSITIONS: Record<
  string,
  Array<'processing' | 'shipped' | 'delivered' | 'completed' | 'cancelled' | 'refunded'>
> = {
  pending: ['cancelled'],
  paid: ['processing', 'cancelled', 'refunded'],
  processing: ['shipped', 'cancelled', 'refunded'],
  shipped: ['delivered', 'completed', 'refunded'],
  delivered: ['completed', 'refunded'],
  completed: ['refunded'],
  cancelled: [],
  refunded: [],
}

/**
 * OrderService — orchestrates order lifecycle.
 * Coordinates between Product, Wallet, Entitlement, and Cart services.
 */
export class OrderService {
  constructor(private deps: OrderServices & { orderDao: OrderDao }) {}

  async createOrder(
    buyerId: string,
    shopId: string,
    items: CartPurchase[],
    buyerNote: string | undefined,
    idempotencyKey: string,
    actor: Actor,
    expectedAmount: number,
    shippingAddress?: ShippingAddress,
  ) {
    return cartOrder(
      this.deps,
      buyerId,
      shopId,
      items,
      buyerNote,
      idempotencyKey,
      actor,
      expectedAmount,
      shippingAddress,
    )
  }

  /* ───────── Query ───────── */

  async getOrderDetail(orderId: string, userId: string) {
    const order = await this.deps.orderDao.findById(orderId)
    if (!order) throw Object.assign(new Error('Order not found'), { status: 404 })
    if (order.buyerId !== userId)
      await this.deps.shopScopeService.requireShopManager(order.shopId, userId)
    const items = await this.deps.orderDao.getItems(orderId)
    return { ...order, items }
  }

  async listOrders(scope: OrderScope, query: OrderPageQuery) {
    if (scope.kind === 'merchant')
      await this.deps.shopScopeService.requireShopManager(scope.shopId, scope.userId)
    const { limit, offset } = query
    const rows = await this.deps.orderDao.list(scope, { ...query, limit: limit + 1 })
    return {
      items: await this.deps.orderDao.withItems(rows.slice(0, limit)),
      nextOffset: rows.length > limit ? offset + limit : null,
    }
  }

  async transitionOrder(orderId: string, command: OrderCommand) {
    const { actor, status } = command
    const isBuyer = command.kind === 'buyer'
    const extra =
      !isBuyer && (command.trackingNo !== undefined || command.sellerNote !== undefined)
        ? { trackingNo: command.trackingNo, sellerNote: command.sellerNote }
        : undefined
    return this.deps.db.transaction(async (tx) => {
      if (!isBuyer) await lockMerchant(tx, actor, command.shopId)
      const rights = await lockOrderRights(tx, orderId)
      const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).for('update')
      if (!order || (!isBuyer && order.shopId !== command.shopId))
        throw apiError('ORDER_NOT_FOUND', 404)
      if (isBuyer && actorUserId(actor) !== order.buyerId) throw apiError('ORDER_FORBIDDEN', 403)
      // A retry by the same authorized principal must not move funds twice.
      if (order.status === status && !extra) return order
      if (isBuyer && status === 'cancelled' && !['pending', 'paid'].includes(order.status))
        throw apiError('ORDER_CANNOT_BE_CANCELLED', 400)
      const changing = status !== order.status
      if (changing) {
        const allowed = ORDER_STATE_TRANSITIONS[order.status] ?? []
        if (
          status === 'completed' &&
          rights.some((r) => r.status === 'pending_force_majeure_review')
        )
          throw apiError('ORDER_REFUND_REVIEW_REQUIRED', 409)
        const directService =
          ((status === 'completed' && isBuyer) || (status === 'delivered' && !isBuyer)) &&
          ['paid', 'processing'].includes(order.status) &&
          rights.some((r) => r.resourceType === 'service') &&
          !order.shippingAddress &&
          (
            await tx
              .select({ productId: orderItems.productId })
              .from(orderItems)
              .where(eq(orderItems.orderId, order.id))
          ).every((item) => item.productId && rights.some((r) => r.productId === item.productId))
        if (!allowed.includes(status) && !directService) throw apiError('INVALID_ORDER_TRANSITION')
        if (status === 'completed') await settleCartOrder(tx, this.deps, order)
        if (status === 'refunded' || status === 'cancelled') {
          if (
            rights.some(
              (row) =>
                (isBuyer && needsExternalReview(row)) ||
                row.status === 'pending_force_majeure_review' ||
                (row.renewalOrderId && row.renewalOrderId !== orderId),
            )
          )
            throw apiError('ORDER_REFUND_REVIEW_REQUIRED', 409)
          if (order.status !== 'pending' && order.totalAmount > 0)
            await refundPaidOrder(
              tx,
              this.deps,
              order,
              order.totalAmount,
              '退款 - 订单 ' + order.orderNo,
            )
          for (const right of rights) {
            await tx
              .update(entitlements)
              .set({
                isActive: false,
                status: 'revoked',
                revokedAt: new Date(),
                revocationReason: 'order_refund',
                nextRenewalAt: null,
                updatedAt: new Date(),
              })
              .where(eq(entitlements.id, right.id))
          }
        }
      }
      const [updated] = await tx
        .update(orders)
        .set({
          status,
          ...extra,
          updatedAt: new Date(),
          ...(changing && status === 'completed' ? { completedAt: new Date() } : {}),
          ...(changing && status === 'shipped' ? { shippedAt: new Date() } : {}),
          ...(changing && status === 'cancelled' ? { cancelledAt: new Date() } : {}),
        })
        .where(eq(orders.id, order.id))
        .returning()
      if (!updated) throw apiError('ORDER_NOT_FOUND', 404)
      await this.deps.economyAuditService.record(
        {
          actor,
          action: isBuyer
            ? status === 'completed'
              ? 'order.complete'
              : 'order.cancel'
            : 'order.status',
          resource: { kind: 'order', id: order.id },
          scope: { kind: 'shop', id: order.shopId },
          result: 'succeeded',
          request: extra,
          metadata: { before: order.status, after: status },
        },
        tx,
      )
      return updated
    })
  }
}
