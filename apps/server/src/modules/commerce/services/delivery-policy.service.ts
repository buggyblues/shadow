import { requireEconomyActivity } from '../../../security/economy-account'
import { and, eq } from 'drizzle-orm'
import type { Database, DatabaseTransaction } from '../../../db'
import {
  users,
  agents,
  commerceDeliverables,
  commerceOffers,
  communityAssetDefinitions,
  entitlements,
  orders,
  shops,
  type commerceFulfillmentJobs,
} from '../../../db/schema'
import { apiError } from '../../../lib/api-error'
import type { ChannelAccessService } from '../../messaging/services/channel-access.service'
import { grantStatus, requireGrantIssuer } from '../grant-policy'
import { sellerForShop } from '../merchant-policy'

type Offer = typeof commerceOffers.$inferSelect
type Delivery = typeof commerceDeliverables.$inferSelect
type Job = typeof commerceFulfillmentJobs.$inferSelect
type Resource = { resourceId: string; resourceType: string }
type Scope = { shop: typeof shops.$inferSelect; offer: Offer; resource: Resource }
type Target = { id: string; kind: string }

export async function checkSender(tx: DatabaseTransaction, sender: string, seller: string) {
  const [owned] = await tx
    .select({ id: agents.id })
    .from(agents)
    .innerJoin(users, and(eq(users.id, agents.userId), eq(users.isBot, true)))
    .where(and(eq(agents.userId, sender), eq(agents.ownerId, seller)))
    .for('share')
  if (!owned) throw apiError('DELIVERY_SENDER_FORBIDDEN', 403)
}

export class DeliveryPolicyService {
  constructor(private deps: { db: Database; channelAccessService: ChannelAccessService }) {}

  async preview(shopId: string, resource: Resource | null, deliveries: Delivery[]) {
    for (const item of deliveries) {
      if (
        item.kind === 'paid_file' &&
        (item.resourceType !== 'workspace_file' ||
          resource?.resourceType !== 'workspace_file' ||
          resource.resourceId !== item.resourceId)
      )
        throw apiError('DELIVERY_FILE_MISMATCH', 403)
    }
    if (resource && ['workspace_file', 'external_app'].includes(resource.resourceType))
      await this.deps.db.transaction((tx) => requireGrantIssuer(tx, shopId, resource))
  }

  async definition(tx: DatabaseTransaction, scope: Scope, delivery: Delivery, seller: string) {
    const { shop, offer, resource } = scope
    if (
      offer.shopId !== shop.id ||
      delivery.productId !== offer.productId ||
      delivery.offerId !== offer.id ||
      delivery.status !== 'active'
    )
      throw apiError('DELIVERY_SCOPE_MISMATCH', 403)
    if (delivery.kind === 'currency') {
      // Shop managers cannot create a platform incentive. This origin is
      // controlled by the service and cannot be set by the merchant API.
      if (offer.originKind !== 'platform') throw apiError('PLATFORM_REWARD_REQUIRED', 403)
      const amount = delivery.metadata?.amount
      if (
        typeof amount !== 'number' ||
        !Number.isSafeInteger(amount) ||
        amount <= 0 ||
        amount > 100000000
      )
        throw apiError('COMMERCE_CURRENCY_DELIVERABLE_INVALID', 400)
    }
    if (delivery.kind === 'community_asset') {
      if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(delivery.resourceId))
        throw apiError('INVALID_DELIVERY_RESOURCE', 400)
      const [definition] = await tx
        .select({ id: communityAssetDefinitions.id })
        .from(communityAssetDefinitions)
        .where(
          and(
            eq(communityAssetDefinitions.id, delivery.resourceId),
            eq(communityAssetDefinitions.shopId, shop.id),
            eq(communityAssetDefinitions.status, 'active'),
          ),
        )
        .for('share')
      if (!definition) throw apiError('DELIVERY_ASSET_FORBIDDEN', 403)
    }
    if (delivery.kind === 'paid_file') {
      if (
        delivery.resourceType !== 'workspace_file' ||
        resource.resourceType !== 'workspace_file' ||
        delivery.resourceId !== resource.resourceId
      )
        throw apiError('DELIVERY_FILE_MISMATCH', 403)
      await requireGrantIssuer(tx, shop.id, resource)
    }
    if (
      delivery.kind === 'entitlement' &&
      (delivery.resourceType !== resource.resourceType ||
        delivery.resourceId !== resource.resourceId)
    )
      throw apiError('DELIVERY_ENTITLEMENT_MISMATCH', 403)
    const sender = delivery.senderBotUserId ?? offer.sellerBotUserId
    if (['message', 'external'].includes(delivery.kind)) {
      const message = delivery.metadata?.message
      if (!sender || typeof message !== 'string' || !message.trim() || message.length > 4000)
        throw apiError('DELIVERY_MESSAGE_REQUIRED', 400)
    }
    if (sender) await checkSender(tx, sender, seller)
    return sender
  }

  private async destination(
    tx: DatabaseTransaction,
    scope: Scope,
    delivery: Delivery,
    buyerId: string,
    target: Target | undefined,
    sender: string | null,
  ) {
    if (!['message', 'paid_file', 'external'].includes(delivery.kind)) return
    if (!target && delivery.kind === 'paid_file') return
    if (!target || target.kind !== 'channel' || !sender || buyerId === sender)
      throw apiError('DELIVERY_DESTINATION_REQUIRED', 400)
    await this.checkChannel(tx, scope, target, buyerId, sender)
  }

  private async checkChannel(
    tx: DatabaseTransaction,
    scope: Scope,
    target: Target,
    buyerId: string,
    sender?: string,
  ) {
    const access = this.deps.channelAccessService
    const channel = await access.assertDelivery(tx, target.id, buyerId, sender)
    if (scope.shop.serverId && channel.serverId !== scope.shop.serverId)
      throw apiError('DELIVERY_CHANNEL_MISMATCH', 403)
    const surface = channel.kind === 'dm' ? 'dm' : 'channel'
    if (!scope.offer.allowedSurfaces?.includes(surface))
      throw apiError('COMMERCE_OFFER_SURFACE_NOT_ALLOWED', 403)
  }

  async purchase(
    tx: DatabaseTransaction,
    scope: Scope,
    deliveries: Delivery[],
    buyerId: string,
    target?: Target,
  ) {
    const seller = await sellerForShop(tx, scope.shop)
    if (scope.offer.sellerUserId !== seller) throw apiError('OFFER_SELLER_CHANGED', 409)
    await requireEconomyActivity(tx, seller)
    if (scope.offer.sellerBotUserId) await checkSender(tx, scope.offer.sellerBotUserId, seller)
    const active = await tx
      .select()
      .from(commerceDeliverables)
      .where(
        and(
          eq(commerceDeliverables.offerId, scope.offer.id),
          eq(commerceDeliverables.status, 'active'),
        ),
      )
      .for('share')
    if (
      active.length !== deliveries.length ||
      active.some(
        (row) =>
          !deliveries.some(
            (previous) =>
              row.id === previous.id && row.updatedAt.getTime() === previous.updatedAt.getTime(),
          ),
      )
    )
      throw apiError('CHECKOUT_DELIVERY_CHANGED', 409)
    if (target && !active.some((item) => ['paid_file', 'message', 'external'].includes(item.kind)))
      await this.checkChannel(tx, scope, target, buyerId)
    for (const delivery of active) {
      const sender = await this.definition(tx, scope, delivery, seller)
      await this.destination(tx, scope, delivery, buyerId, target, sender)
    }
    return seller
  }

  async job(tx: DatabaseTransaction, job: Job, delivery: Delivery) {
    if (!job.entitlementId || !job.orderId) throw apiError('DELIVERY_ORDER_NOT_FOUND', 404)
    const [resource] = await tx
      .select()
      .from(entitlements)
      .where(eq(entitlements.id, job.entitlementId))
      .for('share')
    if (
      !resource ||
      resource.userId !== job.buyerId ||
      resource.orderId !== job.orderId ||
      resource.offerId !== delivery.offerId ||
      resource.productId !== delivery.productId ||
      grantStatus(resource) !== 'active'
    )
      throw apiError('DELIVERY_GRANT_INACTIVE', 403)
    const [record] = await tx
      .select({ order: orders, offer: commerceOffers, shop: shops })
      .from(orders)
      .innerJoin(shops, eq(orders.shopId, shops.id))
      .innerJoin(
        commerceOffers,
        and(eq(commerceOffers.id, delivery.offerId), eq(commerceOffers.shopId, shops.id)),
      )
      .where(and(eq(orders.id, job.orderId), eq(orders.buyerId, job.buyerId)))
      .for('share')
    if (
      !record?.order.paidAt ||
      record.shop.id !== resource.shopId ||
      record.shop.status !== 'active' ||
      ['cancelled', 'refunded'].includes(record.order.status)
    )
      throw apiError('DELIVERY_ORDER_INACTIVE', 403)
    const scope = { offer: record.offer, shop: record.shop, resource }
    const seller = await sellerForShop(tx, scope.shop)
    const sender = await this.definition(tx, scope, delivery, seller)
    if (job.senderBotUserId !== sender) throw apiError('DELIVERY_SENDER_CHANGED', 403)
    await this.destination(
      tx,
      scope,
      delivery,
      job.buyerId,
      job.destinationId && job.destinationKind
        ? { id: job.destinationId, kind: job.destinationKind }
        : undefined,
      sender,
    )
  }
}
