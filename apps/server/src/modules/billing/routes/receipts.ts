import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../../bootstrap/services'
import { authMiddleware } from '../../../middleware/auth.middleware'
import { sessionActor } from '../../../security/actor'

export function createReceiptHandler(container: AppContainer) {
  const h = new Hono()
  const params = zValidator('param', z.object({ transactionId: z.string().uuid() }))
  h.get('/:transactionId', authMiddleware, params, async (c) =>
    c.json(
      await container
        .resolve('receiptsService')
        .receipt(sessionActor(c.get('actor')).userId, c.req.valid('param').transactionId),
    ),
  )
  h.post(
    '/:transactionId/retry',
    authMiddleware,
    params,
    zValidator('json', z.object({}).strict()),
    async (c) =>
      c.json(
        await container
          .resolve('receiptsService')
          .retry(sessionActor(c.get('actor')).userId, c.req.valid('param').transactionId),
        202,
      ),
  )
  return h
}
