import { checkSender, type DeliveryPolicyService } from './delivery-policy.service'
import { sellerForShop, lockMerchant, eligibleOfferSeller } from '../merchant-policy'
import { resolveProductEntitlementResource } from './entitlement-resource'
import type { EconomyIdempotencyService } from '../../billing/services/economy-idempotency.service'
import { actorUserId, type Actor } from '../../../security/actor'
import { lookupDefaultOffer } from '../default-offer'
import { and, desc, eq, ilike, or, inArray, sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import {
  agents,
  channelMembers,
  members,
  skus,
  commerceDeliverables,
  commerceOffers,
  products,
  shops,
  commerceFulfillmentJobs,
  entitlements,
} from '../../../db/schema'
import { apiError } from '../../../lib/api-error'
import type { ProductService } from './product.service'
import type { ShopService } from './shop.service'

export type CommerceSurface = 'channel' | 'dm'

type ProductDetail = Awaited<ReturnType<ProductService['getProductDetail']>>
type ShopRecord = NonNullable<Awaited<ReturnType<ShopService['getShopById']>>>

export function isActiveWindow(offer: { startsAt: Date | null; expiresAt: Date | null }) {
  const now = Date.now()
  if (offer.startsAt && offer.startsAt.getTime() > now) return false
  if (offer.expiresAt && offer.expiresAt.getTime() <= now) return false
  return true
}

export class CommerceOfferService {
  constructor(
    private deps: {
      db: Database
      economyIdempotencyService: EconomyIdempotencyService
      deliveryPolicyService: DeliveryPolicyService
      productService: ProductService
      shopService: ShopService
    },
  ) {}

  private get db() {
    return this.deps.db
  }

  async createOffer(input: {
    actor: Actor
    shopId: string
    productId: string
    originKind?: 'server' | 'user' | 'platform'
    originServerId?: string | null
    sellerUserId?: string | null
    sellerBotUserId?: string | null
    allowedSurfaces?: CommerceSurface[]
    visibility?: string
    eligibility?: Record<string, unknown>
    priceOverride?: number | null
    status?: 'draft' | 'active' | 'paused' | 'archived'
    metadata?: Record<string, unknown>
  }) {
    return this.db.transaction(async (tx) => {
      const shop = await lockMerchant(tx, input.actor, input.shopId)
      if (input.originKind === 'platform') throw apiError('PLATFORM_OFFER_REQUIRED', 403)
      const [product] = await tx
        .select({ id: products.id })
        .from(products)
        .where(and(eq(products.id, input.productId), eq(products.shopId, shop.id)))
        .for('share')
      if (!product) throw apiError('PRODUCT_SHOP_MISMATCH', 400)
      const seller = await sellerForShop(tx, shop)
      if (input.sellerBotUserId) await checkSender(tx, input.sellerBotUserId, seller)
      const [offer] = await tx
        .insert(commerceOffers)
        .values({
          shopId: input.shopId,
          productId: input.productId,
          originKind: input.originKind ?? 'server',
          originServerId: input.originServerId ?? null,
          sellerUserId: seller,
          sellerBotUserId: input.sellerBotUserId ?? null,
          allowedSurfaces: input.allowedSurfaces ?? ['channel', 'dm'],
          visibility: input.visibility ?? 'login_required',
          eligibility: input.eligibility ?? {},
          priceOverride: input.priceOverride ?? null,
          status: input.status ?? 'active',
          metadata: { ...input.metadata, defaultOffer: false },
        })
        .returning()
      if (!offer) throw apiError('COMMERCE_OFFER_CREATE_FAILED', 500)
      return offer
    })
  }

  async getDefaultOfferForProduct(productId: string) {
    return lookupDefaultOffer(this.db, productId)
  }

  async listActiveOffersForShop(shopId: string, opts?: { keyword?: string; limit?: number }) {
    const conditions = [
      eq(commerceOffers.shopId, shopId),
      eq(commerceOffers.status, 'active'),
      eq(products.status, 'active'),
    ]
    if (opts?.keyword) conditions.push(ilike(products.name, `%${opts.keyword}%`))

    return this.db
      .select({ offer: commerceOffers })
      .from(commerceOffers)
      .innerJoin(products, eq(products.id, commerceOffers.productId))
      .where(and(...conditions))
      .orderBy(desc(commerceOffers.updatedAt))
      .limit(opts?.limit ?? 50)
      .then((rows) => rows.map((row) => row.offer))
  }

  async forConversation(input: {
    userId: string
    channelId: string
    scope: { kind: 'dm'; peerId: string } | { kind: 'channel'; serverId: string }
    keyword?: string
    limit: number
    offset: number
  }) {
    const { userId, channelId, scope, keyword, limit, offset } = input
    // The channel and its participants come from the access policy. Apply
    // visibility in SQL before pagination, including current merchant ownership.
    const visible =
      scope.kind === 'dm'
        ? and(
            eq(shops.scopeKind, 'user'),
            or(
              inArray(shops.ownerUserId, [userId, scope.peerId]),
              inArray(commerceOffers.sellerBotUserId, [userId, scope.peerId]),
            ),
          )
        : or(
            and(eq(shops.scopeKind, 'server'), eq(shops.serverId, scope.serverId)),
            and(
              eq(shops.scopeKind, 'user'),
              or(
                eq(shops.ownerUserId, userId),
                sql`exists (select 1 from ${agents} a
              join ${channelMembers} cm on cm.user_id=a.user_id and cm.channel_id=${channelId}
              join ${members} team on team.user_id=a.user_id and team.server_id=${scope.serverId}
              where a.user_id=${shops.ownerUserId})`,
              ),
            ),
          )
    const config = products.entitlementConfig
    const rows = await this.db
      .select({ offer: commerceOffers, product: products, shop: shops })
      .from(commerceOffers)
      .innerJoin(products, eq(products.id, commerceOffers.productId))
      .innerJoin(shops, and(eq(shops.id, commerceOffers.shopId), eq(products.shopId, shops.id)))
      .where(
        and(
          visible,
          eligibleOfferSeller(),
          eq(commerceOffers.status, 'active'),
          eq(products.status, 'active'),
          eq(products.type, 'entitlement'),
          eq(shops.status, 'active'),
          keyword ? ilike(products.name, `%${keyword}%`) : undefined,
          sql`${commerceOffers.visibility}<>'private' and ${shops.visibility}<>'private'
         and (${commerceOffers.startsAt} is null or ${commerceOffers.startsAt}<=statement_timestamp())
         and (${commerceOffers.expiresAt} is null or ${commerceOffers.expiresAt}>statement_timestamp())
         and ${commerceOffers.allowedSurfaces} ? ${scope.kind}
         and case jsonb_typeof(${config}) when 'array' then jsonb_array_length(${config})=1 when 'object' then true else false end
         and (not exists(select 1 from ${skus} k where k.product_id=${products.id})
           or exists(select 1 from ${skus} k where k.product_id=${products.id} and k.is_active and k.stock>0))`,
        ),
      )
      .orderBy(desc(commerceOffers.updatedAt), desc(commerceOffers.id))
      .offset(offset)
      .limit(limit + 1)
    const page = rows.slice(0, limit)
    const detail = await this.deps.productService.detailsFor([
      ...new Set(page.map((row) => row.product.id)),
    ])
    return {
      items: page.map((row) => ({
        ...row,
        product: { ...row.product, ...detail(row.product.id) },
      })),
      nextOffset: rows.length > limit ? offset + limit : null,
    }
  }

  async getOfferBundle(offerId: string): Promise<{
    offer: typeof commerceOffers.$inferSelect
    product: ProductDetail
    shop: ShopRecord
    activeSeller: boolean
  }> {
    const [sale] = await this.db
      .select({ offer: commerceOffers, shop: shops, activeSeller: eligibleOfferSeller() })
      .from(commerceOffers)
      .innerJoin(shops, eq(commerceOffers.shopId, shops.id))
      .where(eq(commerceOffers.id, offerId))
      .limit(1)
    if (!sale) throw apiError('COMMERCE_OFFER_NOT_FOUND', 404)
    const product = await this.deps.productService.getProductDetail(sale.offer.productId)
    if (product.shopId !== sale.shop.id) throw apiError('SHOP_NOT_FOUND', 404)
    return { ...sale, product }
  }

  async requireActiveOfferForSurface(offerId: string, surface: CommerceSurface | 'conversation') {
    const bundle = await this.getOfferBundle(offerId)
    if (!bundle.activeSeller || bundle.offer.status !== 'active' || !isActiveWindow(bundle.offer)) {
      throw apiError('COMMERCE_OFFER_NOT_ACTIVE', 400)
    }
    if (bundle.product.status !== 'active') {
      throw apiError('PRODUCT_NOT_ACTIVE', 400)
    }
    if (
      bundle.shop.status !== 'active' ||
      bundle.offer.visibility === 'private' ||
      bundle.shop.visibility === 'private'
    ) {
      throw apiError('SHOP_NOT_FOUND', 404)
    }
    const surfaces = bundle.offer.allowedSurfaces
    // Purchases resolve the real channel kind under the checkout lock.
    if (surface !== 'conversation' && !surfaces?.includes(surface)) {
      throw apiError('COMMERCE_OFFER_SURFACE_NOT_ALLOWED', 403)
    }
    return bundle
  }

  async createDeliverable(input: {
    actor: Actor
    offerId: string
    idempotencyKey?: string
    productId?: string
    kind?: 'paid_file' | 'message' | 'external' | 'entitlement' | 'community_asset' | 'currency'
    resourceType?: string
    resourceId: string
    senderBotUserId?: string | null
    deliveryTiming?: string
    messageTemplateKey?: string | null
    status?: 'active' | 'paused' | 'archived'
    metadata?: Record<string, unknown>
  }) {
    const bundle = await this.getOfferBundle(input.offerId)
    if (input.kind === 'currency' || bundle.offer.originKind === 'platform')
      throw apiError('PLATFORM_REWARD_REQUIRED', 403)
    return this.db.transaction(async (tx) => {
      const shop = await lockMerchant(tx, input.actor, bundle.shop.id)
      const [product] = await tx
        .select()
        .from(products)
        .where(and(eq(products.id, bundle.product.id), eq(products.shopId, shop.id)))
        .for('share')
      const [offer] = await tx
        .select()
        .from(commerceOffers)
        .where(eq(commerceOffers.id, input.offerId))
        .for('update')
      if (
        !product ||
        product.type !== 'entitlement' ||
        (Array.isArray(product.entitlementConfig) && product.entitlementConfig.length !== 1)
      )
        throw apiError('SINGLE_GRANT_REQUIRED', 400)
      const resource = resolveProductEntitlementResource(product)
      if (!resource || !offer || offer.originKind === 'platform')
        throw apiError('DELIVERY_SCOPE_MISMATCH', 403)
      const insert = async () => {
        const active = await tx
          .select({ id: commerceDeliverables.id })
          .from(commerceDeliverables)
          .where(
            and(
              eq(commerceDeliverables.offerId, offer.id),
              eq(commerceDeliverables.status, 'active'),
            ),
          )
          .limit(32)
        if (active.length >= 32) throw apiError('DELIVERABLE_LIMIT_EXCEEDED', 409)
        const [deliverable] = await tx
          .insert(commerceDeliverables)
          .values({
            offerId: input.offerId,
            productId: input.productId ?? bundle.product.id,
            kind: input.kind ?? 'paid_file',
            resourceType: input.resourceType ?? 'workspace_file',
            resourceId: input.resourceId,
            senderBotUserId: input.senderBotUserId ?? offer.sellerBotUserId,
            deliveryTiming: input.deliveryTiming ?? 'after_purchase',
            messageTemplateKey: input.messageTemplateKey ?? null,
            status: input.status ?? 'active',
            metadata: input.metadata ?? {},
          })
          .returning()
        if (!deliverable) throw apiError('COMMERCE_DELIVERABLE_CREATE_FAILED', 500)
        await this.deps.deliveryPolicyService.definition(
          tx,
          { shop, offer, resource },
          deliverable,
          await sellerForShop(tx, shop),
        )
        return deliverable.id
      }
      const { actor, idempotencyKey, ...request } = input
      const id = idempotencyKey
        ? await this.deps.economyIdempotencyService.once(
            tx,
            {
              actorUserId: actorUserId(actor),
              action: 'offer.delivery.add',
              key: idempotencyKey,
              request: { shopId: shop.id, ...request },
            },
            insert,
          )
        : await insert()
      const [saved] = await tx
        .select()
        .from(commerceDeliverables)
        .where(and(eq(commerceDeliverables.id, id), eq(commerceDeliverables.offerId, offer.id)))
      if (!saved) throw apiError('COMMERCE_DELIVERABLE_UNAVAILABLE', 409)
      return saved
    })
  }

  async archiveDeliverable(actor: Actor, shopId: string, offerId: string, id: string) {
    return this.db.transaction(async (tx) => {
      await lockMerchant(tx, actor, shopId)
      const [offer] = await tx
        .select()
        .from(commerceOffers)
        .where(and(eq(commerceOffers.id, offerId), eq(commerceOffers.shopId, shopId)))
        .for('update')
      if (!offer || offer.originKind === 'platform') throw apiError('OFFER_SHOP_MISMATCH', 403)
      const [current] = await tx
        .select()
        .from(commerceDeliverables)
        .where(and(eq(commerceDeliverables.id, id), eq(commerceDeliverables.offerId, offer.id)))
        .for('update')
      if (!current) throw apiError('COMMERCE_DELIVERABLE_UNAVAILABLE', 404)
      if (current.status === 'archived') return current
      const [pending] = await tx
        .select({ id: commerceFulfillmentJobs.id })
        .from(commerceFulfillmentJobs)
        .innerJoin(entitlements, eq(entitlements.id, commerceFulfillmentJobs.entitlementId))
        .where(
          and(
            eq(commerceFulfillmentJobs.deliverableId, id),
            inArray(commerceFulfillmentJobs.status, ['pending', 'sending', 'failed']),
            eq(entitlements.isActive, true),
          ),
        )
        .limit(1)
      if (pending) throw apiError('DELIVERABLE_IN_USE', 409)
      const [saved] = await tx
        .update(commerceDeliverables)
        .set({ status: 'archived', updatedAt: new Date() })
        .where(eq(commerceDeliverables.id, id))
        .returning()
      if (!saved) throw apiError('COMMERCE_DELIVERABLE_UNAVAILABLE', 409)
      return saved
    })
  }

  async listDeliverablesForOffer(offerId: string) {
    return this.db
      .select()
      .from(commerceDeliverables)
      .where(
        and(eq(commerceDeliverables.offerId, offerId), eq(commerceDeliverables.status, 'active')),
      )
  }
}
