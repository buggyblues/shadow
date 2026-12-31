import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import type { AppContainer } from '../../bootstrap/services'
import { pageQuery, commandKey, economicReason } from '../../lib/economy-input'
import type { Hono } from 'hono'

export function registerAdminWallet(adminHandler: Hono, container: AppContainer) {
  const order = z.object({ orderId: z.string().uuid() })
  adminHandler.get(
    '/recharge/orders',
    zValidator(
      'query',
      pageQuery.extend({
        userId: z.string().uuid().optional(),
        attentionOnly: z.enum(['true', 'false']).default('true'),
      }),
    ),
    async (c) => {
      const { attentionOnly, ...rest } = c.req.valid('query')
      return c.json(
        await container
          .resolve('paymentOperationsService')
          .list({ ...rest, attentionOnly: attentionOnly === 'true' }),
      )
    },
  )
  adminHandler.get('/recharge/orders/:orderId', zValidator('param', order), async (c) =>
    c.json(await container.resolve('paymentOperationsService').read(c.req.valid('param').orderId)),
  )
  adminHandler.post(
    '/recharge/orders/:orderId/refund',
    zValidator('param', order),
    zValidator(
      'json',
      z
        .object({
          amount: z.number().int().min(1).max(2147483647),
          expectedRefundedAmount: z.number().int().min(0).max(2147483647),
          reason: economicReason,
          idempotencyKey: commandKey,
        })
        .strict(),
    ),
    async (c) =>
      c.json(
        await container
          .resolve('paymentOperationsService')
          .refund(c.get('actor'), c.req.valid('param').orderId, c.req.valid('json')),
      ),
  )
  adminHandler.post(
    '/recharge/orders/:orderId/reconcile',
    zValidator('param', order),
    zValidator('json', z.object({ reason: economicReason, idempotencyKey: commandKey }).strict()),
    async (c) =>
      c.json(
        await container
          .resolve('paymentOperationsService')
          .reconcile(c.get('actor'), c.req.valid('param').orderId, c.req.valid('json')),
      ),
  )
  adminHandler.get(
    '/wallet/audit',
    zValidator('query', z.object({ userId: z.string().uuid() }).strict()),
    async (c) =>
      c.json(await container.resolve('walletOperationsService').audit(c.req.valid('query').userId)),
  )
  adminHandler.post(
    '/wallet/adjustments',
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
            .refine((value) => value !== 0),
          reason: economicReason,
          idempotencyKey: commandKey,
        })
        .strict(),
    ),
    async (c) =>
      c.json(
        await container
          .resolve('walletOperationsService')
          .adjust(c.get('actor'), c.req.valid('json')),
        201,
      ),
  )
}
