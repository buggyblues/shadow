import { zValidator } from '@hono/zod-validator'
import type { Hono } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../bootstrap/services'
import { apiError } from '../../lib/api-error'
import { commandKey } from '../../lib/economy-input'

const createOfferSchema = z.object({
  productId: z.string().uuid(),
  allowedSurfaces: z
    .array(z.enum(['channel', 'dm']))
    .min(1)
    .max(2)
    .optional(),
  visibility: z.enum(['private', 'login_required', 'public']).optional(),
  priceOverride: z.number().int().min(0).nullable().optional(),
  sellerBotUserId: z.string().uuid().nullable().optional(),
  status: z.enum(['draft', 'active', 'paused', 'archived']).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

const createDeliverableSchema = z.object({
  kind: z
    .enum(['paid_file', 'message', 'external', 'entitlement', 'community_asset', 'currency'])
    .optional(),
  resourceType: z.string().min(1).max(80).optional(),
  resourceId: z.string().trim().min(1).max(300),
  idempotencyKey: commandKey.optional(),
  senderBotUserId: z.string().uuid().nullable().optional(),
  messageTemplateKey: z.string().max(120).nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})
const messageMetadata = z
  .object({
    message: z.string().trim().min(1).max(4000).optional(),
    summary: z.string().trim().max(500).optional(),
  })
  .strict()
const offerPath = z.object({ shopId: z.string().uuid(), offerId: z.string().uuid() })
export function registerShopOffers(h: Hono, container: AppContainer) {
  h.get('/shops/:shopId/offers', async (c) => {
    const user = c.get('user')
    const shopScopeService = container.resolve('shopScopeService')
    const commerceOfferService = container.resolve('commerceOfferService')
    await shopScopeService.requireShopManager(c.req.param('shopId'), user.userId)
    return c.json({
      offers: await commerceOfferService.listActiveOffersForShop(c.req.param('shopId'), {
        keyword: c.req.query('keyword') || undefined,
        limit: Number(c.req.query('limit')) || 50,
      }),
    })
  })

  h.post('/shops/:shopId/offers', zValidator('json', createOfferSchema), async (c) => {
    const user = c.get('user')
    const shopScopeService = container.resolve('shopScopeService')
    const productService = container.resolve('productService')
    const commerceOfferService = container.resolve('commerceOfferService')
    const shop = await shopScopeService.requireShopManager(c.req.param('shopId'), user.userId)
    const input = c.req.valid('json')
    const product = await productService.getProductById(input.productId)
    if (product.shopId !== shop.id) throw apiError('PRODUCT_SHOP_MISMATCH', 400)
    return c.json(
      await commerceOfferService.createOffer({
        actor: c.get('actor'),
        shopId: shop.id,
        productId: product.id,
        originKind: shop.scopeKind === 'server' ? 'server' : 'user',
        originServerId: shop.serverId,
        sellerUserId: user.userId,
        sellerBotUserId: input.sellerBotUserId,
        allowedSurfaces: input.allowedSurfaces,
        visibility: input.visibility,
        priceOverride: input.priceOverride,
        status: input.status,
        metadata: input.metadata,
      }),
      201,
    )
  })

  h.get(
    '/shops/:shopId/offers/:offerId/deliverables',
    zValidator('param', offerPath),
    async (c) => {
      const { shopId, offerId } = c.req.valid('param')
      await container.resolve('shopScopeService').requireShopManager(shopId, c.get('user').userId)
      const service = container.resolve('commerceOfferService')
      const { shop } = await service.getOfferBundle(offerId)
      if (shop.id !== shopId) throw apiError('OFFER_SHOP_MISMATCH', 400)
      return c.json({ items: await service.listDeliverablesForOffer(offerId) })
    },
  )
  h.delete(
    '/shops/:shopId/offers/:offerId/deliverables/:deliverableId',
    zValidator('param', offerPath.extend({ deliverableId: z.string().uuid() })),
    async (c) => {
      const { shopId, offerId, deliverableId } = c.req.valid('param')
      await container.resolve('shopScopeService').requireShopManager(shopId, c.get('user').userId)
      return c.json(
        await container
          .resolve('commerceOfferService')
          .archiveDeliverable(c.get('actor'), shopId, offerId, deliverableId),
      )
    },
  )
  h.post(
    '/shops/:shopId/offers/:offerId/deliverables',
    zValidator('param', offerPath),
    zValidator('json', createDeliverableSchema),
    async (c) => {
      const user = c.get('user')
      const shopScopeService = container.resolve('shopScopeService')
      const commerceOfferService = container.resolve('commerceOfferService')
      await shopScopeService.requireShopManager(c.req.param('shopId'), user.userId)
      const bundle = await commerceOfferService.getOfferBundle(c.req.param('offerId'))
      if (bundle.shop.id !== c.req.param('shopId')) throw apiError('OFFER_SHOP_MISMATCH', 400)
      const input = c.req.valid('json')
      if (c.get('platformAccount')) {
        if (!input.idempotencyKey) throw apiError('IDEMPOTENCY_KEY_REQUIRED', 400)
        const parsed = messageMetadata.safeParse(input.metadata ?? {})
        if (!parsed.success || input.messageTemplateKey)
          throw apiError('INVALID_DELIVERY_METADATA', 400)
        input.metadata = parsed.data
      }
      return c.json(
        await commerceOfferService.createDeliverable({
          idempotencyKey: input.idempotencyKey,
          actor: c.get('actor'),
          offerId: bundle.offer.id,
          kind: input.kind,
          resourceType: input.resourceType,
          resourceId: input.resourceId,
          senderBotUserId: input.senderBotUserId,
          messageTemplateKey: input.messageTemplateKey,
          metadata: input.metadata,
        }),
        201,
      )
    },
  )
}
