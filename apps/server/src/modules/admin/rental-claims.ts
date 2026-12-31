import { zValidator } from '@hono/zod-validator'
import type { Hono } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../bootstrap/services'
import { commandKey, economicReason, pageQuery } from '../../lib/economy-input'

export function registerRentalClaims(h: Hono, container: AppContainer) {
  h.get(
    '/rentals/claims',
    zValidator(
      'query',
      pageQuery.extend({ view: z.enum(['pending', 'resolved']).default('pending') }),
    ),
    async (c) =>
      c.json(
        await container.resolve('rentalClaimsService').list(c.get('actor'), c.req.valid('query')),
      ),
  )
  h.post(
    '/rentals/claims/:claimId/review',
    zValidator('param', z.object({ claimId: z.string().uuid().toLowerCase() })),
    zValidator(
      'json',
      z
        .object({
          idempotencyKey: commandKey,
          decision: z.enum(['confirmed', 'dismissed']),
          expectedAmount: z.number().int().min(0).max(2147483647),
          reason: economicReason,
        })
        .strict(),
    ),
    async (c) =>
      c.json(
        await container
          .resolve('rentalClaimsService')
          .decide(c.get('actor'), c.req.valid('param').claimId, c.req.valid('json')),
      ),
  )
}
