import type { AppContainer } from '../../../bootstrap/services'
import { ensureThreadSchema } from '../validation/message.schema'
import { asInteractiveBlock, emitThreadEvent, getChannelAccess, getMessageAccess } from './shared'
import type { Hono } from 'hono'

export function registerMessageHistory(messageHandler: Hono, container: AppContainer) {
  // GET /api/messages/:id — single message lookup
  messageHandler.get('/messages/:id', async (c) => {
    const id = c.req.param('id')
    const user = c.get('user')
    const result = await getMessageAccess(container, id, user.userId)
    if (!result.ok) return c.json({ ok: false, error: result.error }, result.status)
    return c.json(result.message)
  })

  // POST /api/messages/:id/thread — ensure the canonical chat thread for a source message.
  messageHandler.post('/messages/:id/thread', async (c) => {
    const id = c.req.param('id')
    const user = c.get('user')
    const parsedInput = ensureThreadSchema.safeParse(await c.req.json().catch(() => ({})))
    if (!parsedInput.success) return c.json({ ok: false, error: 'Invalid request body' }, 400)
    const result = await getMessageAccess(container, id, user.userId)
    if (!result.ok) return c.json({ ok: false, error: result.error }, result.status)
    const messageService = container.resolve('messageService')
    const thread = await messageService.ensureThreadForMessage(id, user.userId, parsedInput.data)
    emitThreadEvent(container, 'thread:created', thread)
    return c.json(thread)
  })

  // GET /api/channels/:channelId/messages/around/:messageId
  messageHandler.get('/channels/:channelId/messages/around/:messageId', async (c) => {
    const messageService = container.resolve('messageService')
    const channelId = c.req.param('channelId')
    const messageId = c.req.param('messageId')
    const limit = Number(c.req.query('limit') ?? '50')
    const user = c.get('user')
    const access = await getChannelAccess(container, channelId, user.userId)
    if (!access.ok) return c.json({ ok: false, error: access.error }, access.status)
    const result = await messageService.getWindowAroundMessage(
      channelId,
      messageId,
      limit,
      user.userId,
    )
    if (!result) return c.json({ ok: false, error: 'Message not found' }, 404)
    return c.json(result)
  })

  // GET /api/channels/:channelId/messages
  messageHandler.get('/channels/:channelId/messages', async (c) => {
    const messageService = container.resolve('messageService')
    const channelId = c.req.param('channelId')
    const limit = Number(c.req.query('limit') ?? '50')
    const cursor = c.req.query('cursor')
    const user = c.get('user')
    const access = await getChannelAccess(container, channelId, user.userId)
    if (!access.ok) return c.json({ ok: false, error: access.error }, access.status)
    const result = await messageService.getByChannelId(channelId, limit, cursor, user.userId)
    return c.json(result)
  })

  // GET /api/messages/:id/interactive-state — fetch the current user's
  // persisted state for rendering one-shot interactive blocks.
  messageHandler.get('/messages/:id/interactive-state', async (c) => {
    const messageService = container.resolve('messageService')
    const sourceId = c.req.param('id')
    const requestedBlockId = c.req.query('blockId')
    const user = c.get('user')

    const sourceResult = await getMessageAccess(
      container,
      sourceId,
      user.userId,
      'Source message not found',
    )
    if (!sourceResult.ok) {
      return c.json({ ok: false, error: sourceResult.error }, sourceResult.status)
    }
    const source = sourceResult.message
    const block = asInteractiveBlock(source.metadata?.interactive)
    if (!block) {
      return c.json({ ok: false, error: 'Source message has no interactive block' }, 400)
    }
    if (requestedBlockId && requestedBlockId !== block.id) {
      return c.json({ ok: false, error: 'blockId mismatch' }, 400)
    }

    return c.json(await messageService.getInteractiveState(sourceId, block.id, user.userId))
  })
}
