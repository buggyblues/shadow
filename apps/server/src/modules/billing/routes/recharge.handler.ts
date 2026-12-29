import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import { pageQuery } from '../../../lib/economy-input'
import type { AppContainer } from '../../../bootstrap/services'
import { authMiddleware } from '../../../middleware/auth.middleware'

const createIntentSchema = z
  .object({
    tier: z.enum(['1000', '3000', '5000', 'custom']),
    customAmount: z.number().int().optional(),
    currency: z.string().length(3).optional(),
    idempotencyKey: z.string().regex(/^[!-~]{8,200}$/),
  })
  .strict()
  .refine((body) => (body.tier === 'custom') === (body.customAmount !== undefined))

export function createRechargeHandler(container: AppContainer) {
  const h = new Hono()
  h.use(
    '*',
    async (c, next) => {
      c.header('Cache-Control', 'private, no-store')
      await next()
    },
    authMiddleware,
  )

  /** GET /api/v1/recharge/config — Recharge tiers and configuration */
  h.get('/config', (c) => {
    const rechargeService = container.resolve('rechargeService')
    return c.json(rechargeService.getConfig())
  })

  /** POST /api/v1/recharge/create-intent — Create Stripe PaymentIntent */
  h.post('/create-intent', zValidator('json', createIntentSchema), async (c) => {
    const user = c.get('user')
    const { tier, customAmount, currency, idempotencyKey } = c.req.valid('json')
    const rechargeService = container.resolve('rechargeService')
    const result = await rechargeService.createPaymentIntent(
      user.userId,
      tier,
      customAmount,
      currency,
      c.get('actor'),
      idempotencyKey,
    )
    return c.json(result, 201)
  })

  /** Owner-only payment, refund and recovery detail. */
  h.get(
    '/orders/:orderId',
    zValidator('param', z.object({ orderId: z.string().uuid() })),
    async (c) =>
      c.json(
        await container
          .resolve('paymentOperationsService')
          .read(c.req.valid('param').orderId, c.get('user').userId),
      ),
  )
  h.get(
    '/history',
    zValidator(
      'query',
      pageQuery.extend({ limit: z.coerce.number().int().min(1).max(100).default(20) }),
    ),
    async (c) => {
      const user = c.get('user')
      const { limit, offset } = c.req.valid('query')
      const rechargeService = container.resolve('rechargeService')
      return c.json(await rechargeService.getHistory(user.userId, limit, offset))
    },
  )

  /** POST /api/v1/recharge/confirm — Confirm payment after 3D Secure */
  h.post(
    '/confirm',
    zValidator('json', z.object({ paymentIntentId: z.string().min(1).max(255) }).strict()),
    async (c) => {
      const user = c.get('user')
      const { paymentIntentId } = c.req.valid('json')
      const rechargeService = container.resolve('rechargeService')
      const order = await rechargeService.confirmPayment(user.userId, paymentIntentId)
      return c.json(order)
    },
  )

  return h
}
