import { pageQuery } from '../../lib/economy-input'
import { z } from 'zod'
import { registerShopProductContext } from './product-context'
import { zValidator } from '@hono/zod-validator'
import { registerMerchantAssets, registerMerchantAssetUpdate } from './merchant-assets'
import type { AppContainer } from '../../bootstrap/services'
import { apiError } from '../../lib/api-error'
import { createProductSchema, updateProductSchema } from './validation/shop.schema'
import { resolveProductWithVisibility, resolveProductMedia } from './shared'
import type { Hono } from 'hono'

export async function visibleProduct(container: AppContainer, productId: string, userId: string) {
  const product = await container.resolve('productService').getProductDetail(productId)
  const scope = container.resolve('shopScopeService')
  await scope.requireVisibleShop(product.shopId, userId)
  if (
    product.status !== 'active' &&
    !(await scope.requireShopManager(product.shopId, userId).catch(() => null))
  )
    throw apiError('PRODUCT_NOT_FOUND', 404)
  return product
}

export function registerShopProducts(h: Hono, container: AppContainer) {
  const shopParams = z.object({ shopId: z.string().uuid() })
  const productParams = shopParams.extend({ productId: z.string().uuid() })
  const catalog = pageQuery.extend({
    status: z.enum(['active', 'draft', 'archived', 'all']).default('active'),
    categoryId: z.string().uuid().optional(),
    keyword: z.string().trim().max(200).optional(),
  })
  h.get(
    '/shops/:shopId/products',
    zValidator('param', shopParams),
    zValidator('query', catalog),
    async (c) => {
      const userId = c.get('user').userId
      const { shopId } = c.req.valid('param')
      const { status, ...options } = c.req.valid('query')
      const scope = container.resolve('shopScopeService')
      await scope.requireVisibleShop(shopId, userId)
      if (status !== 'active') await scope.requireShopManager(shopId, userId)
      const page = await container
        .resolve('productService')
        .getProducts(shopId, { ...options, status: status === 'all' ? undefined : status })
      return c.json({
        ...page,
        items: page.items.map((item) => resolveProductMedia(container, item)),
      })
    },
  )

  registerMerchantAssets(h, container)

  h.get(
    '/products/:productId',
    zValidator('param', z.object({ productId: z.string().uuid() })),
    async (c) => {
      const product = await visibleProduct(
        container,
        c.req.valid('param').productId,
        c.get('user').userId,
      )
      return c.json(await resolveProductWithVisibility(container, product))
    },
  )

  registerShopProductContext(h, container)
  h.post(
    '/shops/:shopId/products',
    zValidator('param', shopParams),
    zValidator('json', createProductSchema),
    async (c) => {
      const body = c.req.valid('json')
      if (c.get('platformAccount') && !body.idempotencyKey)
        throw apiError('IDEMPOTENCY_KEY_REQUIRED', 400)
      const product = await container
        .resolve('catalogService')
        .write(c.get('actor'), c.req.param('shopId'), { kind: 'create', body })
      return c.json(await resolveProductWithVisibility(container, product), 201)
    },
  )
  h.put(
    '/shops/:shopId/products/:productId',
    zValidator('param', productParams),
    zValidator('json', updateProductSchema),
    async (c) => {
      const body = c.req.valid('json')
      if (c.get('platformAccount') && !body.idempotencyKey)
        throw apiError('IDEMPOTENCY_KEY_REQUIRED', 400)
      const product = await container
        .resolve('catalogService')
        .write(c.get('actor'), c.req.param('shopId'), {
          kind: 'update',
          productId: c.req.param('productId'),
          body,
        })
      return c.json(await resolveProductWithVisibility(container, product))
    },
  )
  h.delete('/shops/:shopId/products/:productId', zValidator('param', productParams), async (c) => {
    await container.resolve('catalogService').write(c.get('actor'), c.req.param('shopId'), {
      kind: 'update',
      productId: c.req.param('productId'),
      body: { status: 'archived' },
    })
    return c.json({ ok: true })
  })
  registerMerchantAssetUpdate(h, container)
}
