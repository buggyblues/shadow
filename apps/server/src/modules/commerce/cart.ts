import { zValidator } from '@hono/zod-validator'
import type { AppContainer } from '../../bootstrap/services'
import { createActorContext } from '../../security/actor-context'
import { addToCartSchema, updateCartItemSchema } from './validation/shop.schema'
import type { Hono } from 'hono'

export function registerShopCart(h: Hono, container: AppContainer) {
  /* ══════════════════════════════════════════
     Cart - Server scoped
     ══════════════════════════════════════════ */

  h.get('/servers/:serverId/shop/cart', async (c) => {
    const user = c.get('user')
    const shopUseCase = container.resolve('shopUseCase')
    return c.json(
      await shopUseCase.getCart({
        ctx: createActorContext(c.get('actor'), { route: c.req.path }),
        identifier: c.req.param('serverId'),
        userId: user.userId,
      }),
    )
  })

  h.post('/servers/:serverId/shop/cart', zValidator('json', addToCartSchema), async (c) => {
    const user = c.get('user')
    const shopUseCase = container.resolve('shopUseCase')
    const input = c.req.valid('json')
    return c.json(
      await shopUseCase.addToCart({
        ctx: createActorContext(c.get('actor'), { route: c.req.path }),
        identifier: c.req.param('serverId'),
        userId: user.userId,
        productId: input.productId,
        skuId: input.skuId,
        quantity: input.quantity,
      }),
      201,
    )
  })

  h.put(
    '/servers/:serverId/shop/cart/:itemId',
    zValidator('json', updateCartItemSchema),
    async (c) => {
      const user = c.get('user')
      const cartService = container.resolve('cartService')
      const input = c.req.valid('json')
      const shop = await container.resolve('shopUseCase').getServerShop({
        ctx: createActorContext(c.get('actor')),
        identifier: c.req.param('serverId'),
      })
      const result = await cartService.updateCartItemQuantity(
        c.req.param('itemId'),
        user.userId,
        shop.id,
        input.quantity,
      )
      return c.json(result ?? { ok: true })
    },
  )

  h.delete('/servers/:serverId/shop/cart/:itemId', async (c) => {
    const user = c.get('user')
    const cartService = container.resolve('cartService')
    const shop = await container.resolve('shopUseCase').getServerShop({
      ctx: createActorContext(c.get('actor')),
      identifier: c.req.param('serverId'),
    })
    await cartService.updateCartItemQuantity(c.req.param('itemId'), user.userId, shop.id, 0)
    return c.json({ ok: true })
  })
}
