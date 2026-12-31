import { zValidator } from '@hono/zod-validator'
import type { Hono } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../bootstrap/services'
import { commandKey } from '../../lib/economy-input'
import { messageOffer } from './services/commerce-card.service'
import { errorResponse, UUID_RE } from './shared'

const purchaseProductSchema = z
  .object({
    autoRenew: z.boolean().optional(),
    expectedAmount: z.number().int().positive().max(2147483647),
    skuId: z.string().uuid().optional(),
    expectedFileId: z.string().uuid().optional(),
    idempotencyKey: commandKey,
  })
  .strict()

const purchaseOfferSchema = purchaseProductSchema
  .extend({
    destinationKind: z.literal('channel').optional(),
    destinationId: z.string().uuid().optional(),
  })
  .refine((v) => Boolean(v.destinationId) === Boolean(v.destinationKind))

export function registerShopCheckout(h: Hono, container: AppContainer) {
  h.post(
    '/commerce/offers/:offerId/purchase',
    zValidator('json', purchaseOfferSchema),
    async (c) => {
      const user = c.get('user')
      const entitlementPurchaseService = container.resolve('entitlementPurchaseService')
      const input = c.req.valid('json')
      const destination =
        input.destinationKind && input.destinationId
          ? { kind: input.destinationKind, id: input.destinationId }
          : undefined
      return c.json(
        await entitlementPurchaseService.purchaseOffer({
          buyerId: user.userId,
          offerId: c.req.param('offerId'),
          skuId: input.skuId,
          autoRenew: input.autoRenew,
          expectedAmount: input.expectedAmount,
          expectedFileId: input.expectedFileId,
          idempotencyKey: input.idempotencyKey,
          destination,
          actor: c.get('actor'),
        }),
        201,
      )
    },
  )

  h.get('/commerce/offers/:offerId/checkout-preview', async (c) => {
    const user = c.get('user')
    const commerceCheckoutService = container.resolve('commerceCheckoutService')
    const viewerUserIdQuery = c.req.query('viewerUserId')
    if (viewerUserIdQuery && !UUID_RE.test(viewerUserIdQuery)) {
      return errorResponse(c, 'INVALID_VIEWER_USER_ID', 422)
    }
    const viewerUserId = viewerUserIdQuery || user.userId
    return c.json(
      await commerceCheckoutService.previewOffer({
        userId: viewerUserId,
        actorId: user.userId,
        offerId: c.req.param('offerId'),
        skuId: c.req.query('skuId') || undefined,
        includeWallet: viewerUserId === user.userId,
      }),
    )
  })

  h.post(
    '/shops/:shopId/products/:productId/purchase',
    zValidator('json', purchaseOfferSchema),
    async (c) => {
      const user = c.get('user')
      const entitlementPurchaseService = container.resolve('entitlementPurchaseService')
      const input = c.req.valid('json')
      return c.json(
        await entitlementPurchaseService.purchase({
          buyerId: user.userId,
          shopId: c.req.param('shopId'),
          productId: c.req.param('productId'),
          destination:
            input.destinationKind && input.destinationId
              ? { kind: input.destinationKind, id: input.destinationId }
              : undefined,
          skuId: input.skuId,
          autoRenew: input.autoRenew,
          expectedAmount: input.expectedAmount,
          expectedFileId: input.expectedFileId,
          idempotencyKey: input.idempotencyKey,
          actor: c.get('actor'),
        }),
        201,
      )
    },
  )

  h.post(
    '/messages/:messageId/commerce-cards/:cardId/purchase',
    zValidator('json', purchaseProductSchema),
    async (c) => {
      const user = c.get('user')
      const messageService = container.resolve('messageService')
      const entitlementPurchaseService = container.resolve('entitlementPurchaseService')
      const { messageId, cardId } = c.req.param()
      if (!UUID_RE.test(messageId) || !UUID_RE.test(cardId))
        return errorResponse(c, 'MESSAGE_NOT_FOUND', 404)
      const message = await messageService.getById(messageId)
      if (!message || message.projectDeletedAt) return errorResponse(c, 'MESSAGE_NOT_FOUND', 404)
      const access = await container
        .resolve('channelAccessService')
        .lookup(message.channelId, user.userId)
      if (!access.ok || !access.channel || access.channel.isArchived)
        return errorResponse(c, 'MESSAGE_NOT_FOUND', 404)
      const card = messageOffer(message.metadata, cardId)
      if (!card) return errorResponse(c, 'COMMERCE_CARD_NOT_FOUND', 404)
      const input = c.req.valid('json')
      if (card.skuId && input.skuId && input.skuId !== card.skuId)
        return errorResponse(c, 'COMMERCE_CARD_SKU_MISMATCH', 409)
      return c.json(
        await entitlementPurchaseService.purchaseOffer({
          buyerId: user.userId,
          offerId: card.offerId,
          skuId: card.skuId ?? input.skuId,
          messageCard: { messageId, cardId },
          autoRenew: input.autoRenew,
          expectedAmount: input.expectedAmount,
          expectedFileId: input.expectedFileId,
          idempotencyKey: input.idempotencyKey,
          destination: { kind: 'channel', id: message.channelId },
          actor: c.get('actor'),
        }),
        201,
      )
    },
  )
}
