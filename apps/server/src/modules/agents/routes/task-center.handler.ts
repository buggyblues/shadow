import { pageQuery } from '../../../lib/economy-input'
import { sessionActor } from '../../../security/actor'
import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../../bootstrap/services'
import { authMiddleware } from '../../../middleware/auth.middleware'

export function createTaskCenterHandler(container: AppContainer) {
  const h = new Hono()

  h.use('*', authMiddleware)

  h.get('/tasks', async (c) => {
    const user = sessionActor(c.get('actor'))
    const service = container.resolve('taskCenterService')
    return c.json(await service.getTaskCenter(user.userId))
  })

  h.post(
    '/tasks/:taskKey/claim',
    zValidator('param', z.object({ taskKey: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/) })),
    async (c) => {
      const user = sessionActor(c.get('actor'))
      const { taskKey } = c.req.valid('param')
      const service = container.resolve('taskCenterService')
      return c.json(await service.claimTask(user.userId, taskKey))
    },
  )

  h.get('/tasks/referral-summary', async (c) => {
    const user = sessionActor(c.get('actor'))
    const service = container.resolve('taskCenterService')
    return c.json(await service.getReferralSummary(user.userId))
  })

  h.get('/tasks/rewards', zValidator('query', pageQuery), async (c) => {
    const user = sessionActor(c.get('actor'))
    const service = container.resolve('taskCenterService')
    const { limit, offset } = c.req.valid('query')
    return c.json(await service.getRewardHistory(user.userId, limit, offset))
  })

  return h
}
