import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import type { Hono } from 'hono'
import type { AppContainer } from '../../bootstrap/services'
import { pageQuery } from '../../lib/economy-input'
import { visibleProduct } from './products'
import { createReviewSchema, replyReviewSchema } from './validation/shop.schema'

export function registerShopReviews(h: Hono, container: AppContainer) {
  const id = z.string().uuid()
  const order = z.object({ orderId: id })
  h.get(
    '/products/:productId/reviews',
    zValidator('param', z.object({ productId: id })),
    zValidator('query', pageQuery),
    async (c) => {
      const { productId } = c.req.valid('param')
      const { limit, offset } = c.req.valid('query')
      await visibleProduct(container, productId, c.get('user').userId)
      return c.json(
        await container.resolve('reviewService').getProductReviews(productId, limit, offset),
      )
    },
  )
  h.post(
    '/orders/:orderId/reviews',
    zValidator('param', order),
    zValidator('json', createReviewSchema),
    async (c) =>
      c.json(
        await container
          .resolve('reviewService')
          .createReview(c.get('user').userId, c.req.valid('param').orderId, c.req.valid('json')),
        201,
      ),
  )
  h.get('/orders/:orderId/reviews', zValidator('param', order), async (c) =>
    c.json(
      await container
        .resolve('reviewService')
        .getOrderReviews(c.req.valid('param').orderId, c.get('user').userId),
    ),
  )
  h.put(
    '/shops/:shopId/reviews/:reviewId/reply',
    zValidator('param', z.object({ shopId: id, reviewId: id })),
    zValidator('json', replyReviewSchema),
    async (c) => {
      const { shopId, reviewId } = c.req.valid('param')
      return c.json(
        await container
          .resolve('reviewService')
          .replyToReview(c.get('actor'), shopId, reviewId, c.req.valid('json').reply),
      )
    },
  )
}
