import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import type { AppContainer } from '../../bootstrap/services'
import { apiError } from '../../lib/api-error'
import { resolveEntitlementMedia } from './shared'
import type { Hono } from 'hono'

const cancelEntitlementSchema = z.object({
  reason: z.string().max(500).optional(),
})
export function registerShopEntitlements(h: Hono, container: AppContainer) {
  h.get('/entitlements', async (c) => {
    const user = c.get('user')
    const entitlementService = container.resolve('entitlementService')
    const entitlements = await entitlementService.getAllUserEntitlements(user.userId)
    return c.json(
      entitlements.map((entitlement) => resolveEntitlementMedia(container, entitlement)),
    )
  })

  h.get('/shops/:shopId/entitlements', async (c) => {
    const user = c.get('user')
    const shopScopeService = container.resolve('shopScopeService')
    const entitlementService = container.resolve('entitlementService')
    await shopScopeService.requireShopManager(c.req.param('shopId'), user.userId)
    const entitlements = await entitlementService.getShopEntitlements(c.req.param('shopId'), {
      limit: Number(c.req.query('limit')) || 100,
      offset: Number(c.req.query('offset')) || 0,
    })
    return c.json(
      entitlements.map((entitlement) => resolveEntitlementMedia(container, entitlement)),
    )
  })

  h.get(
    '/entitlements/:entitlementId/periods',
    zValidator('param', z.object({ entitlementId: z.string().uuid() })),
    zValidator(
      'query',
      z.object({
        limit: z.coerce.number().int().min(1).max(100).default(25),
        offset: z.coerce.number().int().min(0).max(1000000).default(0),
      }),
    ),
    async (c) => {
      const service = container.resolve('entitlementService')
      const id = c.req.valid('param').entitlementId
      const right = await service.getEntitlement(id)
      const userId = c.get('user').userId
      if (right.userId !== userId) {
        if (!right.shopId) throw apiError('ENTITLEMENT_ACCESS_FORBIDDEN', 403)
        await container.resolve('shopScopeService').requireShopManager(right.shopId, userId)
      }
      const { limit, offset } = c.req.valid('query')
      return c.json(await service.listPeriods(id, limit, offset))
    },
  )

  h.get(
    '/entitlements/by-order/:orderId',
    zValidator('param', z.object({ orderId: z.string().uuid() })),
    async (c) => {
      const user = c.get('user')
      const entitlementService = container.resolve('entitlementService')
      const shopScopeService = container.resolve('shopScopeService')
      const entitlement = await entitlementService.getEntitlementDetailByOrder(
        c.req.param('orderId'),
      )
      if (entitlement.userId !== user.userId) {
        if (!entitlement.shopId) throw apiError('ENTITLEMENT_ACCESS_FORBIDDEN', 403)
        await shopScopeService.requireShopManager(entitlement.shopId, user.userId)
      }
      return c.json(resolveEntitlementMedia(container, entitlement))
    },
  )

  h.get('/entitlements/:entitlementId', async (c) => {
    const user = c.get('user')
    const entitlementService = container.resolve('entitlementService')
    const shopScopeService = container.resolve('shopScopeService')
    const entitlement = await entitlementService.getEntitlementDetail(c.req.param('entitlementId'))
    if (entitlement.userId !== user.userId) {
      if (!entitlement.shopId) throw apiError('ENTITLEMENT_ACCESS_FORBIDDEN', 403)
      await shopScopeService.requireShopManager(entitlement.shopId, user.userId)
    }
    return c.json(resolveEntitlementMedia(container, entitlement))
  })

  h.get('/entitlements/:entitlementId/verify', async (c) => {
    const user = c.get('user')
    const entitlementService = container.resolve('entitlementService')
    const shopScopeService = container.resolve('shopScopeService')
    const entitlementProvisionerService = container.resolve('entitlementProvisionerService')
    const entitlement = await entitlementService.getEntitlement(c.req.param('entitlementId'))
    if (entitlement.userId !== user.userId) {
      if (!entitlement.shopId) throw apiError('ENTITLEMENT_ACCESS_FORBIDDEN', 403)
      await shopScopeService.requireShopManager(entitlement.shopId, user.userId)
    }
    return c.json(await entitlementProvisionerService.verify(entitlement.id))
  })

  h.post(
    '/entitlements/:entitlementId/cancel',
    zValidator('json', cancelEntitlementSchema),
    async (c) => {
      const user = c.get('user')
      const cancellationService = container.resolve('entitlementCancellationService')
      return c.json(
        await cancellationService.cancel({
          actorUserId: user.userId,
          entitlementId: c.req.param('entitlementId'),
          reason: c.req.valid('json').reason,
          actor: c.get('actor'),
        }),
      )
    },
  )

  h.post(
    '/entitlements/:entitlementId/cancel-renewal',
    zValidator('json', cancelEntitlementSchema),
    async (c) => {
      const user = c.get('user')
      const cancellationService = container.resolve('entitlementCancellationService')
      return c.json(
        await cancellationService.cancelRenewal({
          actorUserId: user.userId,
          entitlementId: c.req.param('entitlementId'),
          reason: c.req.valid('json').reason ?? 'cancel_renewal',
          actor: c.get('actor'),
        }),
      )
    },
  )
}
