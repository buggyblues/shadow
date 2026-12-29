import { zValidator } from '@hono/zod-validator'
import type { Hono } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../../bootstrap/services'
import { commandKey, pageQuery, price } from '../../../lib/economy-input'
import { sessionActor } from '../../../security/actor'

export function registerSubscriptions(app: Hono, container: AppContainer) {
  app.get('/plans', zValidator('query', pageQuery), async (c) => {
    const { limit, offset } = c.req.valid('query')
    return c.json(await container.resolve('planService').list(limit, offset))
  })
  app.get('/subscriptions', zValidator('query', pageQuery), async (c) => {
    const { limit, offset } = c.req.valid('query')
    return c.json(
      await container
        .resolve('subscriptionService')
        .history(sessionActor(c.get('actor')).userId, limit, offset),
    )
  })
  app.post(
    '/subscriptions',
    zValidator(
      'json',
      z
        .object({
          planId: z.string().uuid(),
          method: z.enum(['wallet', 'points']),
          expectedAmount: price,
          autoRenew: z.boolean().default(false),
          idempotencyKey: commandKey,
        })
        .strict(),
    ),
    async (c) =>
      c.json(
        await container
          .resolve('subscriptionService')
          .purchase(c.get('actor'), c.req.valid('json')),
        201,
      ),
  )
  app.put(
    '/subscriptions/:subscriptionId/renewal',
    zValidator('param', z.object({ subscriptionId: z.string().uuid() })),
    zValidator(
      'json',
      z
        .object({
          autoRenew: z.boolean(),
          expectedAmount: price.optional(),
          idempotencyKey: commandKey,
        })
        .strict(),
    ),
    async (c) =>
      c.json(
        await container
          .resolve('subscriptionService')
          .consent(c.get('actor'), c.req.valid('param').subscriptionId, c.req.valid('json')),
      ),
  )
}
