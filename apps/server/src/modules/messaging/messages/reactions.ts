import { zValidator } from '@hono/zod-validator'
import type { AppContainer } from '../../../bootstrap/services'
import { reactionSchema } from '../validation/message.schema'
import { getMessageAccess } from './shared'
import type { Hono } from 'hono'

export function registerMessageReactions(messageHandler: Hono, container: AppContainer) {
  // POST /api/messages/:id/reactions
  messageHandler.post('/messages/:id/reactions', zValidator('json', reactionSchema), async (c) => {
    const messageService = container.resolve('messageService')
    const id = c.req.param('id')
    const input = c.req.valid('json')
    const user = c.get('user')
    const access = await getMessageAccess(container, id, user.userId)
    if (!access.ok) return c.json({ ok: false, error: access.error }, access.status)
    const reaction = await messageService.addReaction(id, user.userId, input)

    // Broadcast reaction via WS
    try {
      const io = container.resolve('io')
      const message = access.message
      if (message) {
        const reactions = await messageService.getReactions(id)
        io.to(`channel:${message.channelId}`).emit('reaction:updated', {
          messageId: id,
          channelId: message.channelId,
          reactions,
        })
      }
    } catch {
      /* io not yet registered */
    }

    return c.json(reaction, 201)
  })

  // DELETE /api/messages/:id/reactions/:emoji
  messageHandler.delete('/messages/:id/reactions/:emoji', async (c) => {
    const messageService = container.resolve('messageService')
    const id = c.req.param('id')
    const emoji = c.req.param('emoji')
    const user = c.get('user')
    const access = await getMessageAccess(container, id, user.userId)
    if (!access.ok) return c.json({ ok: false, error: access.error }, access.status)
    await messageService.removeReaction(id, user.userId, emoji)

    // Broadcast reaction removal via WS
    try {
      const io = container.resolve('io')
      const message = access.message
      if (message) {
        const reactions = await messageService.getReactions(id)
        io.to(`channel:${message.channelId}`).emit('reaction:updated', {
          messageId: id,
          channelId: message.channelId,
          reactions,
        })
      }
    } catch {
      /* io not yet registered */
    }

    return c.json({ ok: true })
  })

  // GET /api/messages/:id/reactions
  messageHandler.get('/messages/:id/reactions', async (c) => {
    const messageService = container.resolve('messageService')
    const id = c.req.param('id')
    const user = c.get('user')
    const access = await getMessageAccess(container, id, user.userId)
    if (!access.ok) return c.json({ ok: false, error: access.error }, access.status)
    const reactions = await messageService.getReactions(id)
    return c.json(reactions)
  })
}
