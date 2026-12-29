import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { implicitSku, selectSku } from '../sku-selection'
import type { ChannelDao } from '../../messaging/data/channel.dao'
import type { ServerDao } from '../../community/data/server.dao'
import { apiError } from '../../../lib/api-error'
import type { CommerceOfferService } from './commerce-offer.service'
import { resolveProductEntitlementResource } from './entitlement-resource'

export type CommerceCardTarget = { kind: 'channel'; channelId: string }

export interface CommerceCard {
  id: string
  kind: 'offer'
  offerId: string
  shopId: string
  shopScope: { kind: 'server' | 'user'; id: string }
  productId: string
  skuId?: string
  snapshot: {
    name: string
    summary?: string | null
    imageUrl?: string | null
    shopName?: string | null
    deliveryPromise?: string | null
    price: number
    currency: string
    productType: 'physical' | 'entitlement'
    billingMode?: 'one_time' | 'fixed_duration' | 'subscription'
    durationSeconds?: number | null
    resourceType?: string
    resourceId?: string
    capability?: string
  }
  purchase: { mode: 'direct' | 'select_sku' | 'open_detail' }
}

function normalizeMetadata(metadata?: Record<string, unknown>) {
  if (!metadata) return {}
  const json = JSON.stringify(metadata)
  if (json.length > 24_000) {
    throw apiError('MESSAGE_METADATA_TOO_LARGE', 400, { maxBytes: 24_000 })
  }
  const allowedKeys = new Set([
    'agentChain',
    'collaboration',
    'copilotContext',
    'interactive',
    'interactiveResponse',
    'mentions',
    'ccConnectDelivery',
    'shadowDelivery',
    'slashCommand',
    'cards',
    'commerceFulfillment',
    'greeting',
    'custom',
  ])
  const normalized: Record<string, unknown> = {}
  const custom: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(metadata)) {
    if (allowedKeys.has(key)) normalized[key] = value
    else custom[key] = value
  }
  if (Object.keys(custom).length > 0) {
    normalized.custom = { ...((normalized.custom as Record<string, unknown>) ?? {}), ...custom }
  }
  return normalized
}

const offerSelection = z.object({
  kind: z.literal('offer'),
  offerId: z.string().uuid(),
  skuId: z.string().uuid().optional(),
})
const cardRequest = offerSelection.strict()
const storedCard = offerSelection.extend({ id: z.string().uuid() })
export function messageOffer(metadata: unknown, cardId: string) {
  const cards = (metadata as { cards?: unknown } | null)?.cards
  if (!Array.isArray(cards)) return
  const card = storedCard.safeParse(cards.find((c) => c?.id === cardId))
  if (card.success) return card.data
}

export class CommerceCardService {
  constructor(
    private deps: {
      channelDao: ChannelDao
      serverDao: ServerDao
      commerceOfferService: CommerceOfferService
    },
  ) {}

  private async assertOfferTarget(input: {
    channel: NonNullable<Awaited<ReturnType<ChannelDao['findById']>>>
    shop: { scopeKind: 'server' | 'user'; serverId: string | null; ownerUserId: string | null }
    sellerUserId?: string | null
    sellerBotUserId?: string | null
  }) {
    const { channel } = input
    if (channel.kind === 'dm') {
      const sellerIds = [input.shop.ownerUserId, input.sellerUserId, input.sellerBotUserId].filter(
        (id): id is string => Boolean(id),
      )
      const participants = new Set([channel.dmUserAId, channel.dmUserBId].filter(Boolean))
      if (
        input.shop.scopeKind !== 'user' ||
        !sellerIds.some((sellerId) => participants.has(sellerId))
      ) {
        throw apiError('DM_PRODUCT_CARD_REQUIRES_PERSONAL_SHOP', 403)
      }
      return
    }

    const serverId = channel.serverId
    if (!serverId) throw apiError('CHANNEL_NOT_FOUND', 404)
    if (input.shop.scopeKind === 'server') {
      if (!input.shop.serverId || serverId !== input.shop.serverId) {
        throw apiError('SERVER_SHOP_PRODUCT_CHANNEL_SCOPE_MISMATCH', 403)
      }
      return
    }
    const sellerIds = [input.shop.ownerUserId, input.sellerUserId, input.sellerBotUserId].filter(
      (id): id is string => Boolean(id),
    )
    const hasSellerInServer = await Promise.all(
      sellerIds.map((sellerId) => this.deps.serverDao.getMember(serverId, sellerId)),
    )
    if (!hasSellerInServer.some(Boolean)) {
      throw apiError('USER_SHOP_PRODUCT_CHANNEL_SCOPE_MISMATCH', 403)
    }
  }

  async buildOfferCard(input: {
    offerId: string
    skuId?: string
    target: CommerceCardTarget
  }): Promise<CommerceCard> {
    const channel = await this.deps.channelDao.findById(input.target.channelId)
    if (
      !channel ||
      channel.kind === 'project' ||
      channel.isArchived ||
      (channel.type && channel.type !== 'text')
    )
      throw apiError('CHANNEL_NOT_FOUND', 404)
    const { offer, product, shop } =
      await this.deps.commerceOfferService.requireActiveOfferForSurface(
        input.offerId,
        channel.kind === 'dm' ? 'dm' : 'channel',
      )
    await this.assertOfferTarget({
      channel,
      shop,
      sellerUserId: offer.sellerUserId,
      sellerBotUserId: offer.sellerBotUserId,
    })

    return { id: randomUUID(), ...this.preview({ offer, product, shop }, input.skuId) }
  }

  async choices(input: Parameters<CommerceOfferService['forConversation']>[0]) {
    const { items, nextOffset } = await this.deps.commerceOfferService.forConversation(input)
    return { items: items.map((row) => this.preview(row)), nextOffset }
  }

  private preview(
    {
      offer,
      product,
      shop,
    }: Pick<
      Awaited<ReturnType<CommerceOfferService['getOfferBundle']>>,
      'offer' | 'product' | 'shop'
    >,
    skuId?: string,
  ): Omit<CommerceCard, 'id'> {
    if (
      product.type !== 'entitlement' ||
      (Array.isArray(product.entitlementConfig) && product.entitlementConfig.length > 1)
    )
      throw apiError('PRODUCT_NOT_ENTITLEMENT_PURCHASABLE', 400)
    const sku = skuId
      ? selectSku(product.skus, product.basePrice, skuId)
      : implicitSku(product.skus, product.basePrice)
    if (sku && sku.stock <= 0) throw apiError('SKU_NOT_AVAILABLE', 400)
    const config = Array.isArray(product.entitlementConfig)
      ? product.entitlementConfig[0]
      : product.entitlementConfig
    const resource = resolveProductEntitlementResource(product)
    const imageUrl = sku?.imageUrl ?? product.media?.[0]?.url ?? null

    return {
      kind: 'offer',
      offerId: offer.id,
      shopId: product.shopId,
      shopScope: {
        kind: shop.scopeKind,
        id: shop.scopeKind === 'server' ? shop.serverId! : shop.ownerUserId!,
      },
      productId: product.id,
      skuId: sku?.id,
      snapshot: {
        name: product.name,
        summary: product.summary,
        imageUrl,
        shopName: shop.name,
        deliveryPromise: config?.privilegeDescription ?? product.summary ?? null,
        price: offer.priceOverride ?? sku?.price ?? product.basePrice,
        currency: offer.currency ?? product.currency,
        productType: product.type,
        billingMode: product.billingMode,
        durationSeconds: config?.durationSeconds ?? config?.renewalPeriodSeconds ?? null,
        resourceType: resource?.resourceType,
        resourceId: resource?.resourceId,
        capability: resource?.capability,
      },
      purchase: { mode: sku || !product.skus.length ? 'direct' : 'select_sku' },
    }
  }

  async normalizeMessageMetadata(
    metadata: Record<string, unknown> | undefined,
    target: CommerceCardTarget,
    offersOnly = false,
  ) {
    const normalized = normalizeMetadata(metadata)
    if (normalized.commerceFulfillment !== undefined) throw apiError('INVALID_COMMERCE_CARD', 400)
    if (normalized.cards === undefined) return normalized
    if (!Array.isArray(normalized.cards) || normalized.cards.length > 8 || !normalized.cards.length)
      throw apiError('INVALID_MESSAGE_CARDS', 400)
    let offers = 0
    const cards: unknown[] = []
    for (const raw of normalized.cards) {
      if (
        !offersOnly &&
        raw?.kind !== 'offer' &&
        raw?.kind !== 'product' &&
        raw?.kind !== 'paid_file'
      ) {
        cards.push(raw)
        continue
      }
      const request = cardRequest.safeParse(raw)
      if (!request.success) throw apiError('INVALID_COMMERCE_CARD', 400)
      if (++offers > 3) throw apiError('INVALID_COMMERCE_CARDS_METADATA', 400, { maxCards: 3 })
      cards.push(await this.buildOfferCard({ ...request.data, target }))
    }
    return { ...normalized, cards }
  }
}
