import { zValidator } from '@hono/zod-validator'
import type { AppContainer } from '../../bootstrap/services'
import { createActorContext } from '../../security/actor-context'
import { createSupportTicketSchema, updateSupportBotSchema } from './validation/shop.schema'
import { UUID_RE, resolveEntitlementMedia } from './shared'
import type { Hono } from 'hono'

export function registerShopSupport(h: Hono, container: AppContainer) {
  /* ══════════════════════════════════════════
     Entitlements - Server scoped
     ══════════════════════════════════════════ */

  h.get('/servers/:serverId/shop/entitlements', async (c) => {
    const user = c.get('user')
    const entitlementService = container.resolve('entitlementService')
    const serverService = container.resolve('serverService')
    const serverId = UUID_RE.test(c.req.param('serverId'))
      ? c.req.param('serverId')
      : (await serverService.getBySlug(c.req.param('serverId'))).id
    const entitlements = await entitlementService.getUserEntitlements(user.userId, serverId)
    return c.json(
      entitlements.map((entitlement) => resolveEntitlementMedia(container, entitlement)),
    )
  })

  /* ══════════════════════════════════════════
     Support / Bot - Server scoped
     ══════════════════════════════════════════ */

  h.put(
    '/servers/:serverId/shop/support/bot',
    zValidator('json', updateSupportBotSchema),
    async (c) => {
      const { botUserId } = c.req.valid('json')
      const shop = await container.resolve('shopUseCase').updateServerShop({
        ctx: createActorContext(c.get('actor'), { route: c.req.path }),
        identifier: c.req.param('serverId'),
        data: { settings: { supportBotUserId: botUserId ?? null } },
      })
      return c.json(shop)
    },
  )

  h.post(
    '/servers/:serverId/shop/support',
    zValidator('json', createSupportTicketSchema),
    async (c) => {
      const user = c.get('user')
      const shopUseCase = container.resolve('shopUseCase')
      const input = c.req.valid('json')
      return c.json(
        await shopUseCase.createSupportTicket({
          ctx: createActorContext(c.get('actor'), { route: c.req.path }),
          identifier: c.req.param('serverId'),
          userId: user.userId,
          message: input.message,
          productId: input.productId,
          images: input.images,
        }),
        201,
      )
    },
  )
}
