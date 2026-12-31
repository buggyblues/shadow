import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import type { Database } from '../../db'
import {
  cartItems,
  entitlements,
  orderItems,
  orders,
  productMedia,
  products,
  shops,
  skus,
} from '../../db/schema'
import { apiError } from '../../lib/api-error'
import type { Actor } from '../../security/actor'
import { requireEconomyActivity } from '../../security/economy-account'
import type { EconomyAuditService } from '../billing/services/economy-audit.service'
import type { EconomyIdempotencyService } from '../billing/services/economy-idempotency.service'
import type { EconomyPolicyService } from '../billing/services/economy-policy.service'
import type { LedgerService } from '../billing/services/ledger.service'
import type { SettlementService } from '../billing/services/settlement.service'
import type { CommunityAssetService } from '../community/services/community-asset.service'
import { preventsRepurchase, requireGrantIssuer } from './grant-policy'
import { sellerForShop } from './merchant-policy'
import { basketDeliveries, checkBasketOffers, enqueueDeliveries } from './order-deliveries'
import { reserveOrderFunds, settleCartOrder } from './order-funds'
import type { DeliveryPolicyService } from './services/delivery-policy.service'
import {
  productAllowsRepeatPurchase,
  resolveProductEntitlementResource,
} from './services/entitlement-resource'
import type { ShopScopeService } from './services/shop-scope.service'
import { selectSku } from './sku-selection'

export type CartPurchase = { productId: string; skuId?: string | null; quantity: number }
export type ShippingAddress = NonNullable<(typeof orders.$inferSelect)['shippingAddress']>
type Receipt = typeof orders.$inferSelect & { items: (typeof orderItems.$inferSelect)[] }
export interface OrderServices {
  deliveryPolicyService: DeliveryPolicyService
  db: Database
  communityAssetService: CommunityAssetService
  ledgerService: LedgerService
  settlementService: SettlementService
  economyAuditService: EconomyAuditService
  economyIdempotencyService: EconomyIdempotencyService
  economyPolicyService: EconomyPolicyService
  shopScopeService: ShopScopeService
}
function identity(items: CartPurchase[]) {
  return JSON.stringify(
    items.map((item) => [item.productId, item.skuId ?? null, item.quantity]).sort(),
  )
}

export async function cartOrder(
  deps: OrderServices,
  buyerId: string,
  shopId: string,
  items: CartPurchase[],
  buyerNote: string | undefined,
  key: string,
  actor: Actor,
  expectedAmount: number,
  shippingAddress?: ShippingAddress,
) {
  if (!Number.isSafeInteger(expectedAmount) || expectedAmount < 1 || expectedAmount > 2147483647)
    throw apiError('CHECKOUT_AMOUNT_REQUIRED', 400)
  if (
    !items.length ||
    items.length > 100 ||
    items.some(
      (item) => !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 10000,
    )
  )
    throw apiError('INVALID_ORDER_ITEMS')
  await deps.economyPolicyService.authorize({
    actor,
    action: 'order.purchase',
    resource: { kind: 'shop', id: shopId },
    scope: { kind: 'shop', id: shopId },
    dataClass: 'financial',
    targetUserId: buyerId,
  })
  const operation = { actorUserId: buyerId, key, action: 'shop.order.create' }
  const visible = await deps.shopScopeService.requireVisibleShop(shopId, buyerId)
  return deps.db.transaction(async (tx) => {
    await requireEconomyActivity(tx, buyerId)
    let receipt: Receipt | undefined
    const orderId = await deps.economyIdempotencyService.once(
      tx,
      {
        ...operation,
        request: {
          shopId,
          items: identity(items),
          buyerNote,
          expectedAmount,
          shippingAddress,
        },
      },
      async () => {
        const ids = [...new Set(items.map((item) => item.productId))]
        // All purchase paths lock the product before testing repeatability.
        const catalog = await tx
          .select()
          .from(products)
          .where(
            and(
              eq(products.shopId, shopId),
              inArray(products.id, ids),
              eq(products.status, 'active'),
            ),
          )
          .orderBy(products.id)
          .for('update')
        if (catalog.length !== ids.length) throw apiError('PRODUCT_UNAVAILABLE')
        const [shop] = await tx
          .select()
          .from(shops)
          .where(
            and(
              eq(shops.id, shopId),
              eq(shops.status, 'active'),
              eq(shops.visibility, visible.visibility),
            ),
          )
          .for('share')
        if (!shop || shop.ownerUserId !== visible.ownerUserId || shop.serverId !== visible.serverId)
          throw apiError('SHOP_NOT_FOUND', 404)
        const seller = await sellerForShop(tx, shop)
        await requireEconomyActivity(tx, seller)
        await checkBasketOffers(tx, ids, shop.id, seller)
        const unique = catalog.filter((p) => !productAllowsRepeatPurchase(p)).map((p) => p.id)
        if (unique.length) {
          const [owned] = await tx
            .select({ id: entitlements.id })
            .from(entitlements)
            .where(
              and(
                eq(entitlements.userId, buyerId),
                inArray(entitlements.productId, unique),
                preventsRepurchase(),
              ),
            )
            .limit(1)
          if (
            owned ||
            unique.some(
              (id) =>
                items
                  .filter((item) => item.productId === id)
                  .reduce((sum, item) => sum + item.quantity, 0) > 1,
            )
          )
            throw apiError('PRODUCT_ALREADY_PURCHASED', 409)
        }
        const unselected = items.filter((item) => !item.skuId).map((item) => item.productId)
        const choices = unselected.length
          ? await tx.select().from(skus).where(inArray(skus.productId, unselected))
          : []
        if (shippingAddress && !catalog.some((p) => p.type === 'physical'))
          throw apiError('SHIPPING_ADDRESS_NOT_APPLICABLE', 400)
        let totalAmount = 0
        let instant = true
        const lines: Omit<typeof orderItems.$inferInsert, 'orderId'>[] = []
        const grants: Omit<typeof entitlements.$inferInsert, 'orderId'>[] = []
        const media = await tx
          .select()
          .from(productMedia)
          .where(inArray(productMedia.productId, ids))
          .orderBy(productMedia.position)
        for (const requested of items) {
          const product = catalog.find((p) => p.id === requested.productId)!
          const item = {
            ...requested,
            skuId:
              requested.skuId ??
              selectSku(
                choices.filter((s) => s.productId === product.id),
                product.basePrice,
              )?.id,
          }
          if (product.currency !== 'shrimp_coin') throw apiError('UNSUPPORTED_ORDER_CURRENCY')
          let price = product.basePrice
          let imageUrl = media.find((m) => m.productId === product.id)?.url
          let specs: string[] = []
          let skuCode: string | null = null
          if (item.skuId) {
            const [sku] = await tx
              .update(skus)
              .set({ stock: sql`${skus.stock} - ${item.quantity}`, updatedAt: new Date() })
              .where(
                and(
                  eq(skus.id, item.skuId),
                  eq(skus.productId, product.id),
                  eq(skus.isActive, true),
                  sql`${skus.stock} >= ${item.quantity}`,
                ),
              )
              .returning()
            if (!sku) throw apiError('INSUFFICIENT_STOCK')
            price = sku.price
            specs = sku.specValues ?? []
            skuCode = sku.skuCode
            imageUrl = sku.imageUrl ?? imageUrl
          }
          if (!Number.isSafeInteger(price) || price < 0) throw apiError('CHECKOUT_PRICE_INVALID')
          totalAmount += price * item.quantity
          lines.push({
            productId: product.id,
            skuId: item.skuId,
            price,
            quantity: item.quantity,
            productName: product.name,
            imageUrl,
            specValues: specs,
          })
          if (product.type !== 'entitlement') instant = false
          else {
            const configs = Array.isArray(product.entitlementConfig)
              ? product.entitlementConfig
              : [product.entitlementConfig]
            if (!configs.length) throw apiError('ENTITLEMENT_PRODUCT_CONFIG_MISSING')
            for (const config of configs) {
              const resource = resolveProductEntitlementResource(product, config, skuCode)
              if (!resource || !config) throw apiError('ENTITLEMENT_PRODUCT_CONFIG_MISSING')
              await requireGrantIssuer(tx, shopId, resource)
              if (resource.resourceType === 'service') instant = false
              const duration = config.durationSeconds ?? config.renewalPeriodSeconds
              if (
                duration != null &&
                (!Number.isSafeInteger(duration) || duration <= 0 || duration > 315576000)
              )
                throw apiError('ENTITLEMENT_PERIOD_INVALID')
              grants.push({
                userId: buyerId,
                serverId: shop.serverId,
                shopId,
                scopeKind: shop.scopeKind,
                productId: product.id,
                resourceType: resource.resourceType,
                resourceId: resource.resourceId,
                capability: resource.capability,
                expiresAt: duration ? new Date(Date.now() + duration * 1000) : null,
                metadata: {
                  autoRenew: false,
                  paidAmount: price * item.quantity,
                  quantity: item.quantity,
                },
              })
            }
          }
          await tx
            .update(products)
            .set({ salesCount: sql`${products.salesCount} + ${item.quantity}` })
            .where(eq(products.id, item.productId))
          // Do not empty unrelated or concurrently edited cart lines on direct checkout.
          await tx
            .delete(cartItems)
            .where(
              and(
                eq(cartItems.shopId, shopId),
                eq(cartItems.userId, buyerId),
                eq(cartItems.productId, product.id),
                eq(cartItems.quantity, item.quantity),
                item.skuId ? eq(cartItems.skuId, item.skuId) : isNull(cartItems.skuId),
              ),
            )
        }
        if (!Number.isSafeInteger(totalAmount) || totalAmount < 1 || totalAmount > 2147483647)
          throw apiError('CHECKOUT_PRICE_INVALID')
        if (totalAmount !== expectedAmount) throw apiError('CHECKOUT_PRICE_CHANGED', 409)
        const bundles = await basketDeliveries(
          tx,
          deps.deliveryPolicyService,
          shop,
          buyerId,
          grants,
        )
        const [order] = await tx
          .insert(orders)
          .values({
            shopId,
            buyerId,
            orderNo: 'SH' + nanoid(22),
            buyerNote,
            shippingAddress,
            totalAmount,
            status: instant ? 'completed' : 'paid',
            paidAt: new Date(),
            completedAt: instant ? new Date() : undefined,
          })
          .returning()
        if (!order) throw apiError('ORDER_CREATE_FAILED', 500)
        const created = await tx
          .insert(orderItems)
          .values(lines.map((line) => ({ ...line, orderId: order.id })))
          .returning()
        await deps.ledgerService.debit(
          {
            userId: buyerId,
            amount: totalAmount,
            type: 'purchase',
            referenceId: order.id,
            referenceType: 'order',
            note: '购买商品 - 订单 ' + order.orderNo,
          },
          tx,
        )
        if (grants.length) {
          const issued = await tx
            .insert(entitlements)
            .values(grants.map((grant) => ({ ...grant, orderId: order.id })))
            .returning()
          for (const grant of issued) {
            const bundle = grant.productId && bundles.get(grant.productId)
            if (bundle) await enqueueDeliveries(tx, grant, bundle.offer, bundle.items)
          }
        }
        await reserveOrderFunds(tx, deps, order, seller)
        if (instant) await settleCartOrder(tx, deps, order)
        await deps.economyAuditService.record(
          {
            actor,
            action: 'shop.order.create',
            resource: { kind: 'order', id: order.id },
            scope: { kind: 'shop', id: shopId },
            idempotencyKey: key,
            request: { shopId, items, buyerNote },
            result: 'succeeded',
            metadata: { totalAmount },
          },
          tx,
        )
        receipt = { ...order, items: created }
        return order.id
      },
    )
    if (receipt) return receipt
    const [current] = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.buyerId, buyerId), eq(orders.shopId, shopId)))
      .for('share')
    if (!current) throw apiError('ORDER_NOT_FOUND', 404)
    const saved = await tx.select().from(orderItems).where(eq(orderItems.orderId, orderId))
    return { ...current, items: saved }
  })
}
