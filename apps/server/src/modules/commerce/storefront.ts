import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import type { AppContainer } from '../../bootstrap/services'
import { apiError } from '../../lib/api-error'
import { resolveShopMedia, errorResponse } from './shared'
import type { Hono } from 'hono'

const createPersonalShopSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  description: z.string().max(2000).nullable().optional(),
  logoUrl: z.string().nullable().optional(),
  bannerUrl: z.string().nullable().optional(),
  visibility: z.enum(['private', 'login_required', 'public']).optional(),
})
export function registerShopStorefront(h: Hono, container: AppContainer) {
  /* ══════════════════════════════════════════
     Scope-neutral commerce foundation
     ══════════════════════════════════════════ */

  h.get('/me/shop', async (c) => {
    const user = c.get('user')
    const shopScopeService = container.resolve('shopScopeService')
    return c.json(
      resolveShopMedia(container, await shopScopeService.getOrCreatePersonalShop(user.userId)),
    )
  })

  h.post('/me/shop', zValidator('json', createPersonalShopSchema), async (c) => {
    const user = c.get('user')
    const shopScopeService = container.resolve('shopScopeService')
    const shopService = container.resolve('shopService')
    const shop = await shopScopeService.getOrCreatePersonalShop(user.userId)
    const updated = await shopService.updateShop(shop.id, c.req.valid('json'))
    if (!updated) throw apiError('SHOP_NOT_FOUND', 404)
    return c.json(resolveShopMedia(container, updated))
  })

  h.get('/users/:userId/shop', async (c) => {
    const shopService = container.resolve('shopService')
    const shop = await shopService.getShopByOwnerUserId(c.req.param('userId'))
    if (!shop || shop.status !== 'active') {
      return errorResponse(c, 'SHOP_NOT_FOUND', 404)
    }
    await container.resolve('shopScopeService').requireVisibleShop(shop.id, c.get('user').userId)
    return c.json(resolveShopMedia(container, shop))
  })

  h.get('/users/:userId/shop/manage', async (c) => {
    const user = c.get('user')
    const shopScopeService = container.resolve('shopScopeService')
    const shop = await shopScopeService.getOrCreatePersonalShop(c.req.param('userId'), user.userId)
    await shopScopeService.requireShopManager(shop.id, user.userId)
    return c.json(resolveShopMedia(container, shop))
  })

  h.post('/users/:userId/shop/manage', zValidator('json', createPersonalShopSchema), async (c) => {
    const user = c.get('user')
    const shopScopeService = container.resolve('shopScopeService')
    const shopService = container.resolve('shopService')
    const shop = await shopScopeService.getOrCreatePersonalShop(c.req.param('userId'), user.userId)
    await shopScopeService.requireShopManager(shop.id, user.userId)
    const updated = await shopService.updateShop(shop.id, c.req.valid('json'))
    if (!updated) throw apiError('SHOP_NOT_FOUND', 404)
    return c.json(resolveShopMedia(container, updated))
  })

  h.get('/shops/:shopId', async (c) => {
    const user = c.get('user')
    const shopScopeService = container.resolve('shopScopeService')
    return c.json(
      resolveShopMedia(
        container,
        await shopScopeService.requireVisibleShop(c.req.param('shopId'), user.userId),
      ),
    )
  })
}
