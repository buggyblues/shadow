import { zValidator } from '@hono/zod-validator'
import type { AppContainer } from '../../../bootstrap/services'
import { updateMessageSchema } from '../validation/message.schema'
import { emitThreadEventById, getMessageAccess } from './shared'
import type { Hono } from 'hono'

export function registerMessageModeration(messageHandler: Hono, container: AppContainer) {
  messageHandler.patch('/messages/:id', zValidator('json', updateMessageSchema), async (c) => {
    const messageService = container.resolve('messageService')
    const id = c.req.param('id')
    const input = c.req.valid('json')
    const user = c.get('user')
    const access = await getMessageAccess(container, id, user.userId)
    if (!access.ok) return c.json({ ok: false, error: access.error }, access.status)
    const message = await messageService.update(
      id,
      user.userId,
      input,
      c.get('firstPartyBusiness') ? c.get('platformAccount')!.sessionId : undefined,
    )

    // Emit WS event
    try {
      const io = container.resolve('io')
      if (message.threadId) {
        io.to(`thread:${message.threadId}`).emit('message:updated', message)
      }
      io.to(`channel:${message.channelId}`).emit('message:updated', message)
    } catch {
      /* io not yet registered */
    }

    return c.json(message)
  })

  // DELETE /api/messages/:id
  messageHandler.delete('/messages/:id', async (c) => {
    const messageService = container.resolve('messageService')
    const agentDao = container.resolve('agentDao')
    const id = c.req.param('id')
    const user = c.get('user')

    // Check if the requester is the bot's owner (can delete bot's messages)
    const access = await getMessageAccess(container, id, user.userId)
    if (!access.ok) return c.json({ ok: false, error: access.error }, access.status)
    const message = access.message

    let canDelete = message.authorId === user.userId
    const firstParty = c.get('firstPartyBusiness')
    if (!firstParty && !canDelete && message.authorId) {
      // Check if the message author is a bot owned by the requester
      const agent = await agentDao.findByUserId(message.authorId)
      if (agent && agent.ownerId === user.userId) {
        canDelete = true
      }
    }
    if (!canDelete) {
      return c.json({ ok: false, error: 'Not authorized to delete this message' }, 403)
    }

    const deleted = firstParty
      ? await messageService.delete(id, user.userId, c.get('platformAccount')!.sessionId)
      : await messageService.deleteById(id)

    // Emit WS event
    try {
      const io = container.resolve('io')
      if (deleted.threadId) {
        io.to(`thread:${deleted.threadId}`).emit('message:deleted', {
          id,
          channelId: deleted.channelId,
        })
      }
      io.to(`channel:${deleted.channelId}`).emit('message:deleted', {
        id,
        channelId: deleted.channelId,
      })
    } catch {
      /* io not yet registered */
    }
    if (deleted.threadId) {
      await emitThreadEventById(container, 'thread:updated', deleted.threadId)
    }

    return c.json({ ok: true })
  })
}
