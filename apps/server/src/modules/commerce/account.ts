import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../bootstrap/services'
import { apiError } from '../../lib/api-error'
import { isOperator } from '../identity/authorization'
import { buildContentDispositionHeader } from '../storage/services/media.service'
import { downloadShopFile } from './shop-files'

export function createAccountCommerce(container: AppContainer) {
  const app = new Hono()
  app.get('/account', async (c) => {
    const userId = c.get('user').userId
    const [operator, membership, wallet] = await Promise.all([
      isOperator(container, c),
      container.resolve('membershipService').getMembership(userId),
      container.resolve('walletService').getWallet(userId),
    ])
    return c.json({
      userId,
      operator,
      membership,
      wallet: { balance: wallet.balance, frozenAmount: wallet.frozenAmount },
    })
  })
  app.get(
    '/access',
    zValidator(
      'query',
      z
        .object({
          resourceType: z.string().trim().min(1).max(80),
          resourceId: z.string().trim().min(1).max(512),
          capability: z.string().trim().min(1).max(80).default('use'),
          serverId: z.string().uuid().optional(),
          shopId: z.string().uuid(),
        })
        .strict(),
    ),
    async (c) => {
      const q = c.req.valid('query')
      const { allowed } = await container.resolve('entitlementAccessService').checkResourceAccess({
        ...q,
        serverId: q.serverId,
        userId: c.get('user').userId,
      })
      return c.json({ allowed })
    },
  )
  app.get(
    '/entitlements/:entitlementId/download',
    zValidator('param', z.object({ entitlementId: z.string().uuid() })),
    async (c) => {
      const userId = c.get('user').userId
      const grant = await container
        .resolve('entitlementService')
        .getEntitlement(c.req.valid('param').entitlementId)
      if (grant.userId === userId && grant.resourceType === 'shop_file')
        return downloadShopFile(container, userId, grant.id)
      if (grant.userId !== userId || grant.resourceType !== 'workspace_file')
        throw apiError('ENTITLEMENT_NOT_FOUND', 404)
      const { file, buffer } = await container
        .resolve('paidFileService')
        .downloadPurchasedFile(userId, grant.id, grant.resourceId)
      return c.body(new Uint8Array(buffer), 200, {
        'Cache-Control': 'private, no-store',
        'Content-Disposition': buildContentDispositionHeader('attachment', file.name),
        'Content-Type': 'application/octet-stream',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'X-Content-Type-Options': 'nosniff',
      })
    },
  )
  return app
}
