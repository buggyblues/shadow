import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { pageQuery } from '../../lib/economy-input'
import type { AppContainer } from '../../bootstrap/services'
import { orderListQuery } from './validation/shop.schema'
import type { Hono } from 'hono'

export function registerShopOrders(h: Hono, container: AppContainer) {
  const params = z.object({ orderId: z.string().uuid() })
  h.get(
    '/orders',
    zValidator('query', orderListQuery.extend({ shopId: z.string().uuid().optional() })),
    async (c) => {
      const { shopId, ...query } = c.req.valid('query')
      return c.json(
        await container
          .resolve('orderService')
          .listOrders({ kind: 'buyer', userId: c.get('user').userId, shopId }, query),
      )
    },
  )
  h.get(
    '/orders/:orderId/deliveries',
    zValidator('param', params),
    zValidator('query', pageQuery),
    async (c) =>
      c.json(
        await container
          .resolve('deliveryOperationsService')
          .forOrder(c.get('user').userId, c.req.valid('param').orderId, c.req.valid('query')),
      ),
  )
  h.get('/orders/:orderId', zValidator('param', params), async (c) => {
    const user = c.get('user')
    const orderService = container.resolve('orderService')
    const shopService = container.resolve('shopService')
    const productService = container.resolve('productService')
    const order = await orderService.getOrderDetail(c.req.valid('param').orderId, user.userId)
    const firstItem = order.items[0]
    const [shop, product] = await Promise.all([
      shopService.getShopById(order.shopId),
      firstItem
        ? productService.getProductDetail(firstItem.productId).catch(() => null)
        : Promise.resolve(null),
    ])
    return c.json({ ...order, shop, product })
  })

  for (const [action, status] of [
    ['cancel', 'cancelled'],
    ['complete', 'completed'],
  ] as const) {
    h.post(`/orders/:orderId/${action}`, zValidator('param', params), async (c) =>
      c.json(
        await container.resolve('orderService').transitionOrder(c.req.valid('param').orderId, {
          kind: 'buyer',
          actor: c.get('actor'),
          status,
        }),
      ),
    )
  }
}
