import { pageQuery } from '../../../lib/economy-input'
import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../../bootstrap/services'
import { apiError } from '../../../lib/api-error'
import { authMiddleware } from '../../../middleware/auth.middleware'

const idempotencyKeySchema = z.string().min(8).max(200)

const transferQuery = pageQuery.extend({
  direction: z.enum(['received', 'sent']).default('received'),
})
const tipSchema = z.object({
  recipientUserId: z.string().uuid(),
  amount: z.number().int().positive().max(100_000_000),
  message: z.string().max(1000).optional(),
  context: z
    .object({
      kind: z.string().min(1).max(80),
      id: z.string().min(1).max(160),
    })
    .optional(),
  idempotencyKey: idempotencyKeySchema,
})

const giftSchema = z.object({
  recipientUserId: z.string().uuid(),
  assets: z
    .array(
      z.object({
        assetGrantId: z.string().uuid(),
        quantity: z.number().int().positive().max(1000).optional(),
      }),
    )
    .max(20)
    .optional(),
  currencies: z
    .array(
      z.object({
        currencyCode: z.literal('shrimp_coin'),
        amount: z.number().int().positive().max(100_000_000),
      }),
    )
    .max(5)
    .optional(),
  message: z.string().max(1000).optional(),
  idempotencyKey: idempotencyKeySchema,
})

const consumeAssetSchema = z.object({
  idempotencyKey: idempotencyKeySchema,
})

const assetLifecycleSchema = z.object({
  idempotencyKey: idempotencyKeySchema,
  reason: z.string().max(300).optional(),
})

function resolveAssetImageUrls<T extends { definition?: { imageUrl?: string | null } | null }>(
  container: AppContainer,
  assets: T[],
): T[] {
  const mediaService = container.resolve('mediaService')
  return assets.map(
    (asset) =>
      ({
        ...asset,
        definition: asset.definition
          ? {
              ...asset.definition,
              imageUrl:
                typeof asset.definition.imageUrl === 'string'
                  ? (mediaService.resolveMediaUrl(asset.definition.imageUrl, 'image/png', {
                      variant: 'preview',
                    }) ?? asset.definition.imageUrl)
                  : asset.definition.imageUrl,
            }
          : asset.definition,
      }) as T,
  )
}

export function createEconomyHandler(container: AppContainer) {
  const h = new Hono()
  h.use('*', authMiddleware)

  h.get('/assets', zValidator('query', pageQuery), async (c) => {
    const user = c.get('user')
    const communityAssetService = container.resolve('communityAssetService')
    const { assets, nextOffset } = await communityAssetService.listUserAssets(
      user.userId,
      c.req.valid('query'),
    )
    return c.json({ assets: resolveAssetImageUrls(container, assets), nextOffset })
  })

  h.get('/assets/:grantId', async (c) => {
    const user = c.get('user')
    const communityAssetService = container.resolve('communityAssetService')
    const row = await communityAssetService.getGrant(c.req.param('grantId'))
    if (!row) throw apiError('COMMUNITY_ASSET_GRANT_NOT_FOUND', 404)
    if (row.grant.ownerUserId !== user.userId) {
      throw apiError('COMMUNITY_ASSET_OWNER_MISMATCH', 403)
    }
    return c.json(resolveAssetImageUrls(container, [row])[0])
  })

  h.post('/assets/:grantId/consume', zValidator('json', consumeAssetSchema), async (c) => {
    const user = c.get('user')
    const communityAssetService = container.resolve('communityAssetService')
    const input = c.req.valid('json')
    return c.json({
      grant: await communityAssetService.consume({
        actorUserId: user.userId,
        grantId: c.req.param('grantId'),
        idempotencyKey: input.idempotencyKey,
        actor: c.get('actor'),
      }),
    })
  })

  h.post('/assets/:grantId/lock', zValidator('json', assetLifecycleSchema), async (c) => {
    const user = c.get('user')
    const communityAssetService = container.resolve('communityAssetService')
    const input = c.req.valid('json')
    return c.json({
      grant: await communityAssetService.lockGrant({
        actorUserId: user.userId,
        grantId: c.req.param('grantId'),
        idempotencyKey: input.idempotencyKey,
        actor: c.get('actor'),
      }),
    })
  })

  h.post('/assets/:grantId/unlock', zValidator('json', assetLifecycleSchema), async (c) => {
    const user = c.get('user')
    const communityAssetService = container.resolve('communityAssetService')
    const input = c.req.valid('json')
    return c.json({
      grant: await communityAssetService.unlockGrant({
        actorUserId: user.userId,
        grantId: c.req.param('grantId'),
        idempotencyKey: input.idempotencyKey,
        actor: c.get('actor'),
      }),
    })
  })

  h.post('/assets/:grantId/revoke', zValidator('json', assetLifecycleSchema), async (c) => {
    const user = c.get('user')
    const communityAssetService = container.resolve('communityAssetService')
    const input = c.req.valid('json')
    return c.json({
      grant: await communityAssetService.revokeGrant({
        actorUserId: user.userId,
        grantId: c.req.param('grantId'),
        idempotencyKey: input.idempotencyKey,
        reason: input.reason,
        actor: c.get('actor'),
      }),
    })
  })

  h.post('/tips', zValidator('json', tipSchema), async (c) => {
    const user = c.get('user')
    const tipService = container.resolve('tipService')
    const input = c.req.valid('json')
    return c.json(
      await tipService.sendTip({
        senderUserId: user.userId,
        recipientUserId: input.recipientUserId,
        amount: input.amount,
        message: input.message,
        context: input.context,
        idempotencyKey: input.idempotencyKey,
        actor: c.get('actor'),
      }),
      201,
    )
  })

  h.get('/tips', zValidator('query', transferQuery), async (c) => {
    const user = c.get('user')
    const tipService = container.resolve('tipService')
    return c.json(await tipService.listForUser(user.userId, c.req.valid('query')))
  })

  h.post('/gifts', zValidator('json', giftSchema), async (c) => {
    const user = c.get('user')
    const giftService = container.resolve('giftService')
    const input = c.req.valid('json')
    return c.json(
      await giftService.sendGift({
        senderUserId: user.userId,
        recipientUserId: input.recipientUserId,
        assets: input.assets,
        currencies: input.currencies,
        message: input.message,
        idempotencyKey: input.idempotencyKey,
        actor: c.get('actor'),
      }),
      201,
    )
  })

  h.get('/gifts', zValidator('query', transferQuery), async (c) => {
    const user = c.get('user')
    const giftService = container.resolve('giftService')
    return c.json(await giftService.listForUser(user.userId, c.req.valid('query')))
  })

  h.get('/settlements/summary', async (c) =>
    c.json(await container.resolve('settlementService').summary(c.get('user').userId)),
  )
  h.get('/settlements', zValidator('query', pageQuery), async (c) => {
    const user = c.get('user')
    const settlementService = container.resolve('settlementService')
    return c.json({
      settlements: await settlementService.listForUser(
        user.userId,
        c.req.valid('query').limit,
        c.req.valid('query').offset,
      ),
    })
  })

  h.post('/settlements/settle', async (c) => {
    const user = c.get('user')
    const settlementService = container.resolve('settlementService')
    await container.resolve('economyPolicyService').authorize({
      actor: c.get('actor'),
      action: 'settlement.process',
      resource: { kind: 'settlement_account', id: user.userId },
      dataClass: 'financial',
      scope: { kind: 'wallet', id: user.userId },
      targetUserId: user.userId,
    })
    return c.json({ settlements: await settlementService.settleAvailableForUser(user.userId) })
  })

  return h
}
