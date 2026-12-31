import { and, eq, inArray, sql } from 'drizzle-orm'
import type { DatabaseTransaction } from '../../db'
import {
  commerceDeliverables,
  commerceFulfillmentJobs,
  commerceOffers,
  type shops,
  type entitlements,
} from '../../db/schema'
import { apiError } from '../../lib/api-error'
import { isActiveWindow } from './services/commerce-offer.service'
import type { DeliveryPolicyService } from './services/delivery-policy.service'

type Offer = typeof commerceOffers.$inferSelect
type Delivery = typeof commerceDeliverables.$inferSelect
type Grant = typeof entitlements.$inferSelect
type BasketRight = Omit<typeof entitlements.$inferInsert, 'orderId'>

// A cart has no destination-specific price override. An existing default
// offer must be live and consistent even when there are no delivery jobs.
export async function checkBasketOffers(
  tx: DatabaseTransaction,
  productIds: string[],
  shopId: string,
  seller: string,
) {
  const rows = await tx
    .select()
    .from(commerceOffers)
    .where(
      and(
        inArray(commerceOffers.productId, productIds),
        sql`${commerceOffers.metadata}->'defaultOffer'='true'::jsonb`,
      ),
    )
    .orderBy(commerceOffers.id)
    .for('share')
  const seen = new Set<string>()
  for (const row of rows) {
    if (
      seen.has(row.productId) ||
      row.shopId !== shopId ||
      row.sellerUserId !== seller ||
      row.status !== 'active' ||
      row.visibility === 'private' ||
      row.priceOverride != null ||
      !isActiveWindow(row)
    )
      throw apiError('OFFER_CHECKOUT_REQUIRED', 409)
    seen.add(row.productId)
  }
  if (seen.size !== productIds.length) throw apiError('OFFER_PUBLICATION_REQUIRED', 409)
}

export async function enqueueDeliveries(
  tx: DatabaseTransaction,
  grant: Pick<Grant, 'id' | 'orderId' | 'userId'>,
  offer: Offer,
  deliverables: Delivery[],
  destination?: { id: string; kind: 'channel' },
) {
  const jobs = []
  for (const item of deliverables) {
    if (item.kind === 'paid_file' && !destination) continue
    const [job] = await tx
      .insert(commerceFulfillmentJobs)
      .values({
        orderId: grant.orderId,
        entitlementId: grant.id,
        deliverableId: item.id,
        buyerId: grant.userId,
        metadata: { deliveryVersion: 1 },
        destinationId: destination?.id,
        destinationKind: destination?.kind,
        senderBotUserId: item.senderBotUserId ?? offer.sellerBotUserId,
      })
      .returning()
    if (!job) throw apiError('DELIVERY_ENQUEUE_FAILED', 500)
    jobs.push(job)
  }
  return jobs
}

// A basket contains products, never an implicit promotion. Apply only active
// default offer deliveries and reject ambiguous quantities before debit.
export async function basketDeliveries(
  tx: DatabaseTransaction,
  policy: DeliveryPolicyService,
  shop: typeof shops.$inferSelect,
  buyerId: string,
  grants: BasketRight[],
) {
  const bundles = new Map<string, { offer: Offer; items: Delivery[] }>()
  if (!grants.length) return bundles
  const products = [
    ...new Set(grants.map((row) => row.productId).filter((id): id is string => Boolean(id))),
  ]
  const rows = await tx
    .select({ offer: commerceOffers, delivery: commerceDeliverables })
    .from(commerceOffers)
    .innerJoin(commerceDeliverables, eq(commerceDeliverables.offerId, commerceOffers.id))
    .where(
      and(
        eq(commerceOffers.shopId, shop.id),
        inArray(commerceOffers.productId, products),
        sql`${commerceOffers.metadata}->'defaultOffer'='true'::jsonb`,
        eq(commerceDeliverables.status, 'active'),
      ),
    )
    .orderBy(commerceOffers.id, commerceDeliverables.id)
    .for('share')
  for (const { offer, delivery } of rows) {
    const bundle = bundles.get(offer.productId) ?? { offer, items: [] }
    if (
      offer.id !== bundle.offer.id ||
      offer.status !== 'active' ||
      offer.visibility === 'private' ||
      !isActiveWindow(offer) ||
      offer.priceOverride != null
    )
      throw apiError('OFFER_CHECKOUT_REQUIRED', 409)
    bundle.items.push(delivery)
    bundles.set(offer.productId, bundle)
  }
  for (const [productId, { offer, items }] of bundles) {
    const matching = grants.filter((item) => item.productId === productId)
    const right = matching[0]
    if (!right || matching.length !== 1 || right.metadata?.quantity !== 1)
      throw apiError('OFFER_CHECKOUT_REQUIRED', 409)
    if (items.some((item) => item.kind === 'message' || item.kind === 'external'))
      throw apiError('DELIVERY_DESTINATION_REQUIRED', 400)
    if (!right.resourceId || !right.resourceType)
      throw apiError('ENTITLEMENT_PRODUCT_CONFIG_MISSING', 400)
    const resource = { resourceId: right.resourceId, resourceType: right.resourceType }
    await policy.purchase(tx, { offer, shop, resource }, items, buyerId)
    right.offerId = offer.id
  }
  return bundles
}
