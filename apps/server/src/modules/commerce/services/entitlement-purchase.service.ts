import { createHash } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import type { Database } from '../../../db'
import {
  commerceFulfillmentJobs,
  commerceIdempotencyKeys,
  commerceOffers,
  entitlementPeriods,
  entitlements,
  messages,
  orderItems,
  orders,
  products,
  shops,
  skus,
} from '../../../db/schema'
import { apiError } from '../../../lib/api-error'
import type { Actor } from '../../../security/actor'
import { requireEconomyActivity } from '../../../security/economy-account'
import type { EconomyAuditService } from '../../billing/services/economy-audit.service'
import type { EconomyPolicyService } from '../../billing/services/economy-policy.service'
import type { LedgerService } from '../../billing/services/ledger.service'
import type { SettlementService } from '../../billing/services/settlement.service'
import { authorizedGrant, grantStatus, preventsRepurchase } from '../grant-policy'
import { enqueueDeliveries } from '../order-deliveries'
import { reserveOrderFunds } from '../order-funds'
import { selectSku } from '../sku-selection'
import { messageOffer } from './commerce-card.service'
import type { CommerceFulfillmentService } from './commerce-fulfillment.service'
import type { CommerceOfferService } from './commerce-offer.service'
import { isActiveWindow } from './commerce-offer.service'
import type { DeliveryPolicyService } from './delivery-policy.service'
import type { EntitlementProvisionerService } from './entitlement-provisioner.service'
import {
  productAllowsRepeatPurchase,
  resolveProductEntitlementResource,
} from './entitlement-resource'
import type { ShopScopeService } from './shop-scope.service'

function isDesktopPetPackTag(tag: string) {
  return ['desktop-pet-pack', 'desktop_pet_pack', '虾豆桌面宠物'].includes(tag)
}

const DESKTOP_PET_PACK_ASSET_TYPE = 'desktop_pet_pack'

function productDesktopPetPackMetadata(product: {
  tags?: string[] | null
}): Record<string, unknown> | null {
  const tags = product.tags ?? []
  if (!tags.some(isDesktopPetPackTag)) return null
  return {
    kind: 'desktop_pet_pack',
    format: 'codex-pet',
    marketplaceTag: 'desktop-pet-pack',
  }
}

export class EntitlementPurchaseService {
  constructor(
    private deps: {
      db: Database
      deliveryPolicyService: DeliveryPolicyService
      ledgerService: LedgerService
      entitlementProvisionerService: EntitlementProvisionerService
      commerceOfferService: CommerceOfferService
      commerceFulfillmentService: CommerceFulfillmentService
      economyPolicyService: EconomyPolicyService
      economyAuditService: EconomyAuditService
      settlementService: SettlementService
      shopScopeService: ShopScopeService
    },
  ) {}

  async purchase(input: {
    buyerId: string
    shopId: string
    productId: string
    destination?: { kind: 'channel'; id: string }
    skuId?: string
    expectedFileId?: string
    autoRenew?: boolean
    expectedAmount: number
    idempotencyKey: string
    actor: Actor
  }) {
    const offer = await this.deps.commerceOfferService.getDefaultOfferForProduct(input.productId)
    if (!offer) throw apiError('OFFER_PUBLICATION_REQUIRED', 409)
    if (offer.shopId !== input.shopId) throw apiError('PRODUCT_SHOP_MISMATCH', 400)
    return this.purchaseOffer({
      buyerId: input.buyerId,
      offerId: offer.id,
      destination: input.destination,
      skuId: input.skuId,
      expectedFileId: input.expectedFileId,
      autoRenew: input.autoRenew,
      expectedAmount: input.expectedAmount,
      idempotencyKey: input.idempotencyKey,
      actor: input.actor,
    })
  }

  async purchaseOffer(input: {
    buyerId: string
    offerId: string
    messageCard?: { messageId: string; cardId: string }
    skuId?: string
    expectedFileId?: string
    autoRenew?: boolean
    expectedAmount: number
    idempotencyKey: string
    destination?: { kind: 'channel'; id: string }
    actor: Actor
  }) {
    if (
      !input.idempotencyKey ||
      input.idempotencyKey.length < 8 ||
      input.idempotencyKey.length > 200
    ) {
      throw apiError('IDEMPOTENCY_KEY_REQUIRED', 400, { maxLength: 200 })
    }

    if (
      !Number.isSafeInteger(input.expectedAmount) ||
      input.expectedAmount < 1 ||
      input.expectedAmount > 2147483647
    )
      throw apiError('CHECKOUT_AMOUNT_REQUIRED', 400)
    const actor = input.actor
    await this.deps.economyPolicyService.authorize({
      actor,
      action: 'offer.purchase',
      resource: { kind: 'offer', id: input.offerId },
      scope: input.destination
        ? { kind: input.destination.kind, id: input.destination.id }
        : { kind: 'offer', id: input.offerId },
      dataClass: 'financial',
      targetUserId: input.buyerId,
    })

    const requestHash = createHash('sha256')
      .update(
        JSON.stringify([
          input.offerId,
          input.skuId,
          input.destination?.kind,
          input.destination?.id,
          input.autoRenew ?? false,
          input.expectedAmount,
          ...(input.expectedFileId ? [{ expectedFileId: input.expectedFileId }] : []),
          ...(input.messageCard ? [input.messageCard.messageId, input.messageCard.cardId] : []),
        ]),
      )
      .digest('hex')
    const command = and(
      eq(commerceIdempotencyKeys.actorUserId, input.buyerId),
      eq(commerceIdempotencyKeys.key, input.idempotencyKey),
      eq(commerceIdempotencyKeys.action, 'entitlement.purchase'),
    )
    const replay = async () => {
      const [key] = await this.deps.db
        .select()
        .from(commerceIdempotencyKeys)
        .where(command)
        .limit(1)
      if (!key) return null
      if (key.status !== 'completed' || !key.referenceId)
        throw apiError('PURCHASE_IN_PROGRESS', 409)
      // Re-read the order and grant. A receipt can never restore stale access.
      if (key.response?.requestHash !== requestHash) throw apiError('IDEMPOTENCY_KEY_CONFLICT', 409)
      const [row] = await this.deps.db
        .select({
          order: {
            id: orders.id,
            orderNo: orders.orderNo,
            status: orders.status,
            totalAmount: orders.totalAmount,
          },
          entitlement: entitlements,
        })
        .from(orders)
        .innerJoin(entitlements, eq(entitlements.orderId, orders.id))
        .where(
          and(
            eq(orders.id, key.referenceId),
            eq(orders.buyerId, input.buyerId),
            eq(entitlements.userId, input.buyerId),
            eq(entitlements.offerId, input.offerId),
            authorizedGrant(),
          ),
        )
        .limit(1)
      if (!row) throw apiError('PURCHASE_RECEIPT_UNAVAILABLE', 409)
      const fulfillmentJobs = await this.deps.db
        .select()
        .from(commerceFulfillmentJobs)
        .where(
          and(
            eq(commerceFulfillmentJobs.orderId, row.order.id),
            eq(commerceFulfillmentJobs.buyerId, input.buyerId),
          ),
        )
      const active = grantStatus(row.entitlement) === 'active'
      const provisioning = active
        ? row.entitlement.metadata?.provisioning
        : { status: 'failed', code: 'ENTITLEMENT_NOT_ACTIVE' }
      return {
        ...row,
        fulfillmentJobs,
        provisioning,
        primaryAction:
          active && ['workspace_file', 'shop_file'].includes(row.entitlement.resourceType)
            ? 'open_content'
            : 'view_detail',
      }
    }
    const original = await replay()
    if (original) return original

    const { offer, product, shop } = input.destination
      ? await this.deps.commerceOfferService.requireActiveOfferForSurface(
          input.offerId,
          'conversation',
        )
      : await this.deps.commerceOfferService.getOfferBundle(input.offerId)
    if (offer.status !== 'active' || !isActiveWindow(offer))
      throw apiError('COMMERCE_OFFER_NOT_ACTIVE', 400)
    if (product.status !== 'active' || product.type !== 'entitlement') {
      throw apiError('PRODUCT_NOT_ENTITLEMENT_PURCHASABLE', 400)
    }
    if (!shop || shop.status !== 'active') {
      throw apiError('SHOP_NOT_FOUND', 404)
    }
    if (shop.visibility === 'private')
      await this.deps.shopScopeService.requireVisibleShop(shop.id, input.buyerId)
    if (offer.visibility === 'private')
      await this.deps.shopScopeService.requireShopManager(shop.id, input.buyerId)
    if (Array.isArray(product.entitlementConfig) && product.entitlementConfig.length > 1)
      throw apiError('BUNDLE_CHECKOUT_REQUIRED', 400)
    const sku = selectSku(product.skus, product.basePrice, input.skuId)
    const price = offer.priceOverride ?? sku?.price ?? product.basePrice
    if (!Number.isSafeInteger(price) || price <= 0 || price > 2147483647)
      throw apiError('CHECKOUT_PRICE_INVALID', 400)
    const productImageUrl =
      sku?.imageUrl ?? product.media?.[0]?.thumbnailUrl ?? product.media?.[0]?.url ?? null
    const productAssetType = product.tags?.find(isDesktopPetPackTag)
      ? DESKTOP_PET_PACK_ASSET_TYPE
      : (product.tags?.find((tag) =>
          [
            'badge',
            'gift',
            'coupon',
            'service_ticket',
            'collectible',
            'content_pass',
            'reward',
          ].includes(tag),
        ) ?? null)
    const desktopPetPack = productDesktopPetPackMetadata(product)
    const entitlementResource = resolveProductEntitlementResource(product, undefined, sku?.skuCode)
    if (!entitlementResource) {
      throw apiError('ENTITLEMENT_PRODUCT_CONFIG_MISSING', 400)
    }
    if (
      input.expectedFileId !== undefined &&
      (entitlementResource.resourceType !== 'shop_file' ||
        input.expectedFileId !== entitlementResource.resourceId)
    )
      throw apiError('PRODUCT_CHANGED', 409)
    const grantsInstantly = entitlementResource.resourceType !== 'service'
    const { config } = entitlementResource
    const durationSeconds = config.durationSeconds ?? config.renewalPeriodSeconds ?? null
    if (
      durationSeconds != null &&
      (!Number.isSafeInteger(durationSeconds) ||
        durationSeconds <= 0 ||
        durationSeconds > 315576000)
    )
      throw apiError('ENTITLEMENT_PERIOD_INVALID', 400)
    if (price !== input.expectedAmount) throw apiError('CHECKOUT_PRICE_CHANGED', 409)
    const renewalPeriodSeconds = config.renewalPeriodSeconds ?? durationSeconds
    if (
      input.autoRenew &&
      (product.billingMode !== 'subscription' ||
        !durationSeconds ||
        !renewalPeriodSeconds ||
        !Number.isSafeInteger(renewalPeriodSeconds) ||
        renewalPeriodSeconds < 1 ||
        renewalPeriodSeconds > 315576000 ||
        !grantsInstantly)
    )
      throw apiError('RENEWAL_CONSENT_REQUIRED', 400)
    const orderNo = `SH${Date.now().toString(36).toUpperCase()}${nanoid(6).toUpperCase()}`
    const deliverables = await this.deps.commerceOfferService.listDeliverablesForOffer(offer.id)

    const result = await this.deps.db.transaction(async (tx) => {
      await requireEconomyActivity(tx, input.buyerId)
      const insertedKeys = await tx
        .insert(commerceIdempotencyKeys)
        .values({
          actorUserId: input.buyerId,
          key: input.idempotencyKey,
          action: 'entitlement.purchase',
          status: 'started',
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        })
        .onConflictDoNothing()
        .returning({ id: commerceIdempotencyKeys.id })
      if (insertedKeys.length === 0) return null

      // Revalidate the quoted rows under locks before debiting. Serializing
      // purchases of the product also closes the non-repeatable check race.
      const current = await tx.execute(sql`select p.id from ${products} p
        join ${commerceOffers} o on o.product_id=p.id and o.shop_id=p.shop_id
        join ${shops} s on s.id=p.shop_id
        where p.id=${product.id} and o.id=${offer.id} and s.id=${shop.id}
        and p.status='active' and o.status='active' and s.status='active' and s.visibility=${shop.visibility}
        and p.type='entitlement' and (o.starts_at is null or o.starts_at<=now()) and (o.expires_at is null or o.expires_at>now())
        and s.owner_user_id is not distinct from ${shop.ownerUserId} and s.server_id is not distinct from ${shop.serverId}
        and o.seller_user_id is not distinct from ${offer.sellerUserId} and o.origin_kind=${offer.originKind} and o.seller_buddy_user_id is not distinct from ${offer.sellerBotUserId}
        and o.allowed_surfaces is not distinct from ${offer.allowedSurfaces ? JSON.stringify(offer.allowedSurfaces) : null}::jsonb
        and o.visibility=${offer.visibility} and (${Boolean(input.skuId)}::boolean or not exists (
          select 1 from ${skus} k where k.product_id=p.id and
          (${sku?.id ?? null}::uuid is null or (k.is_active and k.id is distinct from ${sku?.id ?? null}::uuid))
        ))
        and p.base_price=${product.basePrice} and o.price_override is not distinct from ${offer.priceOverride ?? null}
        and p.billing_mode=${product.billingMode} and p.entitlement_config is not distinct from ${JSON.stringify(product.entitlementConfig ?? null)}::jsonb
        for update of p for share of o,s`)
      if (!current.length) throw apiError('CHECKOUT_PRICE_CHANGED', 409)
      const validatedResource = await this.deps.entitlementProvisionerService.validateProductConfig(
        {
          product,
          shop,
          skuCode: sku?.skuCode,
        },
        tx,
      )

      if (input.messageCard) {
        // A concurrent deletion must settle before charging or wait until the order commits.
        const [source] = await tx
          .select({
            metadata: messages.metadata,
            channelId: messages.channelId,
            deleted: messages.projectDeletedAt,
          })
          .from(messages)
          .where(eq(messages.id, input.messageCard.messageId))
          .for('share')
        const card = messageOffer(source?.metadata, input.messageCard.cardId)
        if (
          !source ||
          source.deleted ||
          source.channelId !== input.destination?.id ||
          card?.offerId !== input.offerId ||
          (card.skuId && card.skuId !== input.skuId)
        )
          throw apiError('COMMERCE_CARD_NOT_FOUND', 404)
      }
      const settlementUserId = await this.deps.deliveryPolicyService.purchase(
        tx,
        { shop, offer, resource: validatedResource },
        deliverables,
        input.buyerId,
        input.destination,
      )
      if (!productAllowsRepeatPurchase(product)) {
        const existingEntitlement = await tx
          .select({ id: entitlements.id })
          .from(entitlements)
          .where(
            and(
              eq(entitlements.userId, input.buyerId),
              eq(entitlements.productId, product.id),
              preventsRepurchase(),
            ),
          )
          .limit(1)
        if (existingEntitlement[0]) {
          throw apiError('PRODUCT_ALREADY_PURCHASED', 409, { productId: product.id })
        }
      }

      if (sku) {
        const stockRows = await tx
          .update(skus)
          .set({ stock: sql`${skus.stock} - 1`, updatedAt: new Date() })
          .where(
            and(
              eq(skus.id, sku.id),
              eq(skus.productId, product.id),
              eq(skus.isActive, true),
              eq(skus.price, sku.price),
              sql`${skus.skuCode} is not distinct from ${sku.skuCode}`,
              sql`${skus.stock} >= 1`,
            ),
          )
          .returning({ id: skus.id })
        if (stockRows.length === 0) {
          throw apiError('INSUFFICIENT_STOCK', 400)
        }
      }

      const paidAt = new Date()
      const expiresAt = durationSeconds ? new Date(paidAt.getTime() + durationSeconds * 1000) : null
      const nextRenewalAt = input.autoRenew ? expiresAt : null
      const [order] = await tx
        .insert(orders)
        .values({
          orderNo,
          shopId: shop.id,
          buyerId: input.buyerId,
          totalAmount: price,
          status: grantsInstantly ? 'completed' : 'paid',
          paidAt,
          completedAt: grantsInstantly ? paidAt : undefined,
        })
        .returning()
      if (!order) throw apiError('ORDER_CREATE_FAILED', 500)

      await this.deps.ledgerService.debit(
        {
          userId: input.buyerId,
          amount: price,
          type: 'purchase',
          referenceId: order.id,
          referenceType: 'order',
          note: `购买虚拟服务 - 订单 ${orderNo}`,
        },
        tx,
      )
      if (!grantsInstantly) await reserveOrderFunds(tx, this.deps, order, settlementUserId)
      else if (settlementUserId) {
        await this.deps.settlementService.createLine(
          {
            sellerUserId: settlementUserId,
            shopId: shop.id,
            sourceType: 'order',
            sourceId: order.id,
            grossAmount: price,
          },
          tx,
        )
      }

      await this.deps.economyAuditService.record(
        {
          actor,
          action: 'commerce.offer.purchase',
          resource: { kind: 'order', id: order.id },
          scope: { kind: 'offer', id: offer.id },
          idempotencyKey: input.idempotencyKey,
          request: {
            offerId: input.offerId,
            skuId: input.skuId,
            destination: input.destination,
          },
          result: 'succeeded',
          metadata: { price, productId: product.id, shopId: shop.id },
        },
        tx,
      )

      await tx.insert(orderItems).values({
        orderId: order.id,
        productId: product.id,
        skuId: sku?.id,
        productName: product.name,
        specValues: sku?.specValues ?? [],
        price,
        quantity: 1,
        imageUrl: sku?.imageUrl ?? product.media?.[0]?.url,
      })

      const [entitlement] = await tx
        .insert(entitlements)
        .values({
          userId: input.buyerId,
          serverId: validatedResource.serverId ?? shop.serverId,
          shopId: shop.id,
          orderId: order.id,
          productId: product.id,
          offerId: offer.id,
          scopeKind: shop.scopeKind,
          resourceType: entitlementResource.resourceType,
          resourceId: entitlementResource.resourceId,
          capability: entitlementResource.capability,
          startsAt: paidAt,
          expiresAt: expiresAt ?? undefined,
          nextRenewalAt: nextRenewalAt ?? undefined,
          metadata: {
            purchaseRequestHash: requestHash,
            autoRenew: input.autoRenew ?? false,
            renewalPeriodSeconds,
            billingMode: product.billingMode,
            paidAmount: price,
            refundBaseAmount: price,
            offerId: offer.id,
            productImageUrl,
            productAssetType,
            productTags: product.tags ?? [],
            ...(desktopPetPack ? { desktopPetPack } : {}),
          },
        })
        .returning()
      if (!entitlement) throw apiError('ENTITLEMENT_CREATE_FAILED', 500)

      if (product.billingMode === 'subscription')
        await tx.insert(entitlementPeriods).values({
          entitlementId: entitlement.id,
          orderId: order.id,
          kind: 'purchase',
          paidAmount: price,
          paidAt,
          startsAt: entitlement.startsAt,
          expiresAt: entitlement.expiresAt,
        })

      const fulfillmentJobs = await enqueueDeliveries(
        tx,
        entitlement,
        offer,
        deliverables,
        input.destination,
      )

      await tx
        .update(products)
        .set({ salesCount: sql`${products.salesCount} + 1`, updatedAt: new Date() })
        .where(eq(products.id, product.id))

      const response = {
        order: { id: order.id, orderNo: order.orderNo, status: order.status, totalAmount: price },
        entitlement,
        fulfillmentJobs,
      }

      await tx
        .update(commerceIdempotencyKeys)
        .set({
          status: 'completed',
          referenceId: order.id,
          response: { requestHash },
          updatedAt: new Date(),
        })
        .where(command)

      return response
    })

    if (!result) {
      const concurrent = await replay()
      if (!concurrent) throw apiError('PURCHASE_IN_PROGRESS', 409)
      return concurrent
    }
    const provisioned = await this.deps.entitlementProvisionerService.provision(
      result.entitlement.id,
    )
    const provisionedResult = {
      ...result,
      primaryAction:
        grantStatus(provisioned.entitlement) === 'active' &&
        ['workspace_file', 'shop_file'].includes(provisioned.entitlement.resourceType)
          ? 'open_content'
          : 'view_detail',
      entitlement: provisioned.entitlement,
      provisioning: provisioned.provisioning,
    }

    if (result.fulfillmentJobs.length > 0) {
      const jobs = await this.deps.commerceFulfillmentService.processJobs(
        result.fulfillmentJobs.map((job) => job.id),
      )
      return { ...provisionedResult, fulfillmentJobs: jobs }
    }

    return provisionedResult
  }
}
