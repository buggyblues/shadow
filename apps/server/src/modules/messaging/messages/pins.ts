import { pageQuery } from '../../../lib/economy-input'
import { z } from 'zod'
import type { AppContainer } from '../../../bootstrap/services'
import { getChannelAccess } from './shared'
import type { Hono } from 'hono'

export function registerMessagePins(handler: Hono, container: AppContainer) {
  for (const method of ['PUT', 'DELETE'] as const) {
    handler.on(method, '/channels/:channelId/pins/:messageId', async (c) => {
      const { channelId, messageId } = c.req.param()
      if (
        !z.string().uuid().safeParse(channelId).success ||
        !z.string().uuid().safeParse(messageId).success
      )
        return c.json({ code: 'INVALID_MESSAGE_ID' }, 400)
      const userId = c.get('user').userId
      const access = await getChannelAccess(container, channelId, userId)
      if (!access.ok) return c.json({ code: 'CHANNEL_ACCESS_DENIED' }, access.status ?? 403)
      if (access.channel?.isArchived) return c.json({ code: 'CHANNEL_ARCHIVED' }, 409)
      return c.json(
        await container
          .resolve('messageService')
          .setPinned(channelId, messageId, userId, method === 'PUT'),
      )
    })
  }
  handler.get('/channels/:channelId/pins', async (c) => {
    const channelId = c.req.param('channelId')
    const parsed = pageQuery.safeParse(c.req.query())
    if (!parsed.success || !z.string().uuid().safeParse(channelId).success)
      return c.json({ code: 'INVALID_PIN_LIST' }, 400)
    const userId = c.get('user').userId
    const access = await getChannelAccess(container, channelId, userId)
    if (!access.ok) return c.json({ code: 'CHANNEL_ACCESS_DENIED' }, access.status ?? 403)
    const { limit, offset } = parsed.data
    return c.json(
      await container.resolve('messageService').getPinnedMessages(channelId, userId, limit, offset),
    )
  })
}
