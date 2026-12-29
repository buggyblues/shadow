import { zValidator } from '@hono/zod-validator'
import type { Hono } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../bootstrap/services'
import { commandKey, economicReason, pageQuery, price } from '../../lib/economy-input'

export function registerAdminSubscriptions(app: Hono, container: AppContainer) {
  app.get('/membership/plans', zValidator('query', pageQuery), async (c) => {
    const { limit, offset } = c.req.valid('query')
    return c.json(await container.resolve('planService').list(limit, offset, true))
  })
  app.post(
    '/membership/plans',
    zValidator(
      'json',
      z
        .object({
          code: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,63}$/),
          name: z
            .string()
            .trim()
            .min(1)
            .max(100)
            .regex(/^[^\r\n]+$/),
          periodDays: z.number().int().min(1).max(366),
          priceCoins: price,
          pricePoints: price.optional(),
          rewardPoints: z.number().int().min(0).max(1000000).default(0),
          idempotencyKey: commandKey,
        })
        .strict(),
    ),
    async (c) =>
      c.json(
        await container.resolve('planService').publish(c.get('actor'), c.req.valid('json')),
        201,
      ),
  )
  app.post(
    '/membership/plans/:planId/retire',
    zValidator('param', z.object({ planId: z.string().uuid() })),
    zValidator('json', z.object({ reason: economicReason }).strict()),
    async (c) =>
      c.json(
        await container
          .resolve('planService')
          .retire(c.get('actor'), c.req.valid('param').planId, c.req.valid('json').reason),
      ),
  )
  app.get(
    '/membership/subscriptions',
    zValidator('query', pageQuery.extend({ userId: z.string().uuid() })),
    async (c) => {
      const { userId, limit, offset } = c.req.valid('query')
      return c.json(await container.resolve('subscriptionService').history(userId, limit, offset))
    },
  )
  app.post(
    '/membership/subscriptions/:subscriptionId/refund',
    zValidator('param', z.object({ subscriptionId: z.string().uuid() })),
    zValidator(
      'json',
      z
        .object({
          periodId: z.string().uuid(),
          reason: economicReason,
          idempotencyKey: commandKey,
        })
        .strict(),
    ),
    async (c) =>
      c.json(
        await container
          .resolve('subscriptionService')
          .refund(c.get('actor'), c.req.valid('param').subscriptionId, c.req.valid('json')),
      ),
  )
  app.post(
    '/points/adjustments',
    zValidator(
      'json',
      z
        .object({
          userId: z.string().uuid(),
          delta: z
            .number()
            .int()
            .min(-1000000)
            .max(1000000)
            .refine((v) => v !== 0),
          reason: economicReason,
          idempotencyKey: commandKey,
        })
        .strict(),
    ),
    async (c) =>
      c.json(
        await container.resolve('pointsService').adjust(c.get('actor'), c.req.valid('json')),
        201,
      ),
  )
  app.get(
    '/points',
    zValidator('query', pageQuery.extend({ userId: z.string().uuid() })),
    async (c) => {
      const { userId, limit, offset } = c.req.valid('query')
      return c.json(await container.resolve('pointsService').history(userId, limit, offset))
    },
  )
}
