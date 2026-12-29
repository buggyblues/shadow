import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import type { AppContainer } from '../../../bootstrap/services'
import { pageQuery } from '../../../lib/economy-input'
import { authMiddleware } from '../../../middleware/auth.middleware'
import { sessionActor } from '../../../security/actor'

export function createRewardsHandler(container: AppContainer) {
  const app = new Hono()
  app.get('/points', authMiddleware, zValidator('query', pageQuery), async (c) => {
    const { limit, offset } = c.req.valid('query')
    return c.json(
      await container
        .resolve('pointsService')
        .history(sessionActor(c.get('actor')).userId, limit, offset),
    )
  })
  return app
}
