import { zValidator } from '@hono/zod-validator'
import type { Hono } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../bootstrap/services'
import {
  createOrderSchema,
  updateOrderStatusSchema,
  orderListQuery,
} from './validation/shop.schema'

const shop = z.object({ shopId: z.string().uuid() })
export function registerMerchantRoutes(app: Hono, container: AppContainer) {
  app.get(
    '/shops/:shopId/orders',
    zValidator('param', shop),
    zValidator('query', orderListQuery),
    async (c) => {
      const { shopId } = c.req.valid('param')
      return c.json(
        await container
          .resolve('orderService')
          .listOrders(
            { kind: 'merchant', userId: c.get('user').userId, shopId },
            c.req.valid('query'),
          ),
      )
    },
  )
  app.post(
    '/shops/:shopId/orders',
    zValidator('param', shop),
    zValidator('json', createOrderSchema),
    async (c) => {
      const { items, buyerNote, idempotencyKey, expectedAmount, shippingAddress } =
        c.req.valid('json')
      const result = await container
        .resolve('orderService')
        .createOrder(
          c.get('user').userId,
          c.req.valid('param').shopId,
          items,
          buyerNote,
          idempotencyKey,
          c.get('actor'),
          expectedAmount,
          shippingAddress,
        )
      return c.json(result, 201)
    },
  )
  app.put(
    '/shops/:shopId/orders/:orderId/status',
    zValidator('param', shop.extend({ orderId: z.string().uuid() })),
    zValidator('json', updateOrderStatusSchema.strict()),
    async (c) => {
      const { shopId, orderId } = c.req.valid('param')
      const input = c.req.valid('json')
      const order = await container
        .resolve('orderService')
        .transitionOrder(orderId, { ...input, kind: 'merchant', actor: c.get('actor'), shopId })
      return c.json(order)
    },
  )
}
