import { zValidator } from '@hono/zod-validator'
import type { Hono } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../bootstrap/services'
import { apiError } from '../../lib/api-error'
import { commandKey, pageQuery } from '../../lib/economy-input'
import { lockMerchant } from './merchant-policy'
import { resolveImageUrl } from './shared'

const createAssetDefinitionSchema = z.object({
  idempotencyKey: commandKey.optional(),
  assetType: z.enum([
    'badge',
    'gift',
    'coupon',
    'service_ticket',
    'collectible',
    'content_pass',
    'reward',
  ]),
  name: z.string().min(1).max(120),
  description: z.string().max(2000).nullable().optional(),
  imageUrl: z.string().min(1).nullable().optional(),
  giftable: z.boolean().optional(),
  transferable: z.boolean().optional(),
  consumable: z.boolean().optional(),
  revocable: z.boolean().optional(),
  expiresAfterDays: z.number().int().min(1).max(3650).nullable().optional(),
  status: z.enum(['draft', 'active', 'paused']).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

const updateAssetDefinitionSchema = createAssetDefinitionSchema
  .omit({ assetType: true })
  .partial()
  .extend({
    status: z.enum(['draft', 'active', 'paused', 'archived']).optional(),
  })

function resolveAssetDefinition<T extends { imageUrl?: string | null }>(
  container: AppContainer,
  definition: T,
): T {
  return {
    ...definition,
    imageUrl: resolveImageUrl(container, definition.imageUrl) as string | null,
  }
}

const path = z.object({ shopId: z.string().uuid() })
export function registerMerchantAssets(h: Hono, container: AppContainer) {
  h.get(
    '/shops/:shopId/assets',
    zValidator('param', path),
    zValidator('query', pageQuery),
    async (c) => {
      const { shopId } = c.req.valid('param')
      await container.resolve('shopScopeService').requireShopManager(shopId, c.get('user').userId)
      const { assets, nextOffset } = await container
        .resolve('assetCatalogService')
        .list(shopId, c.req.valid('query'))
      return c.json({
        assets: assets.map((row) => resolveAssetDefinition(container, row)),
        nextOffset,
      })
    },
  )
  h.post(
    '/shops/:shopId/assets',
    zValidator('param', path),
    zValidator('json', createAssetDefinitionSchema),
    async (c) => {
      const { shopId } = c.req.valid('param')
      const { idempotencyKey, ...changes } = c.req.valid('json')
      if (c.get('platformAccount') && !idempotencyKey)
        throw apiError('IDEMPOTENCY_KEY_REQUIRED', 400)
      const actor = c.get('actor')
      const result = await container.resolve('db').transaction(async (tx) => {
        await lockMerchant(tx, actor, shopId)
        return container
          .resolve('assetCatalogService')
          .save(tx, actor, shopId, { changes }, idempotencyKey)
      })
      return c.json(resolveAssetDefinition(container, result), 201)
    },
  )
}

export function registerMerchantAssetUpdate(h: Hono, container: AppContainer) {
  h.patch(
    '/shops/:shopId/assets/:assetDefinitionId',
    zValidator('param', path.extend({ assetDefinitionId: z.string().uuid() })),
    zValidator('json', updateAssetDefinitionSchema),
    async (c) => {
      const { shopId, assetDefinitionId: id } = c.req.valid('param')
      const { idempotencyKey, ...changes } = c.req.valid('json')
      if (c.get('platformAccount') && !idempotencyKey)
        throw apiError('IDEMPOTENCY_KEY_REQUIRED', 400)
      const actor = c.get('actor')
      const result = await container.resolve('db').transaction(async (tx) => {
        await lockMerchant(tx, actor, shopId)
        return container
          .resolve('assetCatalogService')
          .save(tx, actor, shopId, { changes, id }, idempotencyKey)
      })
      return c.json(resolveAssetDefinition(container, result))
    },
  )
}
