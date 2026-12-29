import { pageQuery } from '../../../lib/economy-input'
import { Hono } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../../bootstrap/services'
import { authMiddleware } from '../../../middleware/auth.middleware'

const filters = pageQuery.extend({
  q: z.string().trim().min(2).max(256),
  serverId: z.string().uuid().optional(),
  channelId: z.string().uuid().optional(),
  authorId: z.string().uuid().optional(),
  hasAttachment: z.enum(['true', 'false']).optional(),
})

export function createSearchHandler(container: AppContainer) {
  const handler = new Hono()
  handler.use('*', authMiddleware)
  handler.get('/messages', async (c) => {
    const parsed = filters.safeParse(c.req.query())
    if (!parsed.success) return c.json({ code: 'INVALID_MESSAGE_SEARCH' }, 400)
    const { q, hasAttachment, ...options } = parsed.data
    return c.json(
      await container.resolve('searchService').searchMessages(c.get('actor'), q, {
        ...options,
        hasAttachment: hasAttachment === 'true',
      }),
    )
  })
  return handler
}
