import { sendAndNotify } from './send'
import { zValidator } from '@hono/zod-validator'
import type { AppContainer } from '../../../bootstrap/services'
import {
  createThreadSchema,
  sendMessageSchema,
  updateThreadSchema,
} from '../validation/message.schema'
import { hasOAuthLinkCards, emitThreadEvent, getChannelAccess } from './shared'
import type { Hono } from 'hono'

export function registerMessageThreads(messageHandler: Hono, container: AppContainer) {
  // POST /api/channels/:channelId/threads
  messageHandler.post(
    '/channels/:channelId/threads',
    zValidator('json', createThreadSchema),
    async (c) => {
      const messageService = container.resolve('messageService')
      const channelId = c.req.param('channelId')
      const input = c.req.valid('json')
      const user = c.get('user')
      const access = await getChannelAccess(container, channelId, user.userId)
      if (!access.ok) return c.json({ ok: false, error: access.error }, access.status)
      const thread = await messageService.createThread(channelId, user.userId, input)
      if (thread) emitThreadEvent(container, 'thread:created', thread)
      return c.json(thread, 201)
    },
  )

  // GET /api/channels/:channelId/threads
  messageHandler.get('/channels/:channelId/threads', async (c) => {
    const messageService = container.resolve('messageService')
    const channelId = c.req.param('channelId')
    const user = c.get('user')
    const access = await getChannelAccess(container, channelId, user.userId)
    if (!access.ok) return c.json({ ok: false, error: access.error }, access.status)
    const threads = await messageService.getThreadsByChannelId(channelId)
    return c.json(threads)
  })

  // GET /api/threads/:id
  messageHandler.get('/threads/:id', async (c) => {
    const messageService = container.resolve('messageService')
    const id = c.req.param('id')
    const user = c.get('user')
    const thread = await messageService.getThread(id)
    const access = await getChannelAccess(container, thread.channelId, user.userId)
    if (!access.ok) return c.json({ ok: false, error: access.error }, access.status)
    return c.json(thread)
  })

  // PATCH /api/threads/:id
  messageHandler.patch('/threads/:id', zValidator('json', updateThreadSchema), async (c) => {
    const messageService = container.resolve('messageService')
    const id = c.req.param('id')
    const input = c.req.valid('json')
    const user = c.get('user')
    const threadBeforeUpdate = await messageService.getThread(id)
    const access = await getChannelAccess(container, threadBeforeUpdate.channelId, user.userId)
    if (!access.ok) return c.json({ ok: false, error: access.error }, access.status)
    const thread = await messageService.updateThread(id, user.userId, input)
    if (thread) emitThreadEvent(container, 'thread:updated', thread)
    return c.json(thread)
  })

  // DELETE /api/threads/:id
  messageHandler.delete('/threads/:id', async (c) => {
    const messageService = container.resolve('messageService')
    const id = c.req.param('id')
    const user = c.get('user')
    const thread = await messageService.getThread(id)
    const access = await getChannelAccess(container, thread.channelId, user.userId)
    if (!access.ok) return c.json({ ok: false, error: access.error }, access.status)
    await messageService.deleteThread(id, user.userId)
    emitThreadEvent(container, 'thread:deleted', thread)
    return c.json({ ok: true })
  })

  // GET /api/threads/:id/messages
  messageHandler.get('/threads/:id/messages', async (c) => {
    const messageService = container.resolve('messageService')
    const id = c.req.param('id')
    const limit = Number(c.req.query('limit') ?? '50')
    const cursor = c.req.query('cursor')
    const user = c.get('user')
    const thread = await messageService.getThread(id)
    const access = await getChannelAccess(container, thread.channelId, user.userId)
    if (!access.ok) return c.json({ ok: false, error: access.error }, access.status)
    const messages = await messageService.getThreadMessages(id, limit, cursor, user.userId)
    return c.json(messages)
  })

  // POST /api/threads/:id/messages
  messageHandler.post('/threads/:id/messages', zValidator('json', sendMessageSchema), async (c) => {
    const messageService = container.resolve('messageService')
    const id = c.req.param('id')
    const input = c.req.valid('json')
    const user = c.get('user')
    if (hasOAuthLinkCards(input.metadata)) {
      return c.json({ ok: false, error: 'OAuth link cards must be sent through OAuth APIs' }, 400)
    }
    const thread = await messageService.getThread(id)
    const access = await getChannelAccess(container, thread.channelId, user.userId)
    if (!access.ok) return c.json({ ok: false, error: access.error }, access.status)
    const message = await sendAndNotify(
      container,
      c,
      thread.channelId,
      input,
      access.channel?.kind,
      id,
    )
    return c.json(message, 201)
  })
}
