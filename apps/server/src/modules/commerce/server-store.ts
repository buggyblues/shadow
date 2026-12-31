import { zValidator } from '@hono/zod-validator'
import type { AppContainer } from '../../bootstrap/services'
import { apiError } from '../../lib/api-error'
import { createActorContext } from '../../security/actor-context'
import {
  createCategorySchema,
  updateCategorySchema,
  updateShopSchema,
} from './validation/shop.schema'
import { resolveShopMedia } from './shared'
import type { Hono } from 'hono'

export function registerShopServerStore(h: Hono, container: AppContainer) {
  /* ══════════════════════════════════════════
     Shop Metadata - Server scoped
     ══════════════════════════════════════════ */

  h.get('/servers/:serverId/shop', async (c) => {
    const shopUseCase = container.resolve('shopUseCase')
    const shop = await shopUseCase.getServerShop({
      ctx: createActorContext(c.get('actor'), { route: c.req.path }),
      identifier: c.req.param('serverId'),
    })
    return c.json(resolveShopMedia(container, shop))
  })

  h.put('/servers/:serverId/shop', zValidator('json', updateShopSchema), async (c) => {
    const shopUseCase = container.resolve('shopUseCase')
    const shop = await shopUseCase.updateServerShop({
      ctx: createActorContext(c.get('actor'), { route: c.req.path }),
      identifier: c.req.param('serverId'),
      data: c.req.valid('json'),
    })
    if (!shop) throw apiError('SHOP_NOT_FOUND', 404)
    return c.json(resolveShopMedia(container, shop))
  })

  /* ══════════════════════════════════════════
     Categories - Server scoped
     ══════════════════════════════════════════ */

  h.get('/servers/:serverId/shop/categories', async (c) => {
    const shopUseCase = container.resolve('shopUseCase')
    return c.json(
      await shopUseCase.getCategories({
        ctx: createActorContext(c.get('actor'), { route: c.req.path }),
        identifier: c.req.param('serverId'),
      }),
    )
  })

  h.post(
    '/servers/:serverId/shop/categories',
    zValidator('json', createCategorySchema),
    async (c) => {
      const shopUseCase = container.resolve('shopUseCase')
      return c.json(
        await shopUseCase.createCategory({
          ctx: createActorContext(c.get('actor'), { route: c.req.path }),
          identifier: c.req.param('serverId'),
          data: c.req.valid('json'),
        }),
        201,
      )
    },
  )

  h.put(
    '/servers/:serverId/shop/categories/:categoryId',
    zValidator('json', updateCategorySchema),
    async (c) => {
      const shopUseCase = container.resolve('shopUseCase')
      return c.json(
        await shopUseCase.updateCategory({
          ctx: createActorContext(c.get('actor'), { route: c.req.path }),
          identifier: c.req.param('serverId'),
          categoryId: c.req.param('categoryId'),
          data: c.req.valid('json'),
        }),
      )
    },
  )

  h.delete('/servers/:serverId/shop/categories/:categoryId', async (c) => {
    const shopUseCase = container.resolve('shopUseCase')
    return c.json(
      await shopUseCase.deleteCategory({
        ctx: createActorContext(c.get('actor'), { route: c.req.path }),
        identifier: c.req.param('serverId'),
        categoryId: c.req.param('categoryId'),
      }),
    )
  })
}
