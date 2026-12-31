import { zValidator } from '@hono/zod-validator'
import type { Hono } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../bootstrap/services'
import { pageQuery, economicReason, commandKey } from '../../lib/economy-input'
import { commerceFulfillmentStatusEnum } from '../../db/schema'

export function registerAdminDeliveries(app: Hono, container: AppContainer) {
  app.get(
    '/commerce/orders/review',
    zValidator('query', pageQuery.extend({ orderId: z.string().uuid().optional() })),
    async (c) =>
      c.json(await container.resolve('settlementService').orderReview(c.req.valid('query'))),
  )
  app.get(
    '/commerce/deliveries',
    zValidator(
      'query',
      pageQuery.extend({
        orderId: z.string().uuid().optional(),
        status: z.enum(commerceFulfillmentStatusEnum.enumValues).optional(),
      }),
    ),
    async (c) =>
      c.json(await container.resolve('deliveryOperationsService').list(c.req.valid('query'))),
  )
  app.post(
    '/commerce/deliveries/:jobId/retry',
    zValidator('param', z.object({ jobId: z.string().uuid() })),
    zValidator('json', z.object({ reason: economicReason, idempotencyKey: commandKey }).strict()),
    async (c) =>
      c.json(
        await container
          .resolve('deliveryOperationsService')
          .retry(c.get('actor'), c.req.valid('param').jobId, c.req.valid('json')),
      ),
  )
}
