import { apiError } from '../../../lib/api-error'
import { receiveMessageFile } from '../../storage/services/message-files'
import { sendAndNotify } from '../messages/send'
import { conversationFile } from '../services/conversation-files'
import { sendMessageSchema } from '../validation/message.schema'
import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../../bootstrap/services'

const id = z
  .string()
  .uuid()
  .transform((value) => value.toLowerCase())
const route = z.object({ channelId: id })
const room = z.object({ threadId: id.optional() }).strict()
const fileMessage = z
  .object({
    clientId: id,
    content: sendMessageSchema.shape.content.or(z.literal('')).default(''),
    replyToId: id.optional(),
    threadId: id.optional(),
  })
  .strict()
export function createAccountConversation(container: AppContainer) {
  const h = new Hono()
  h.get(
    '/channels/:channelId/read-state',
    zValidator('param', route),
    zValidator('query', room),
    async (c) => {
      const target = { ...c.req.valid('param'), ...c.req.valid('query') }
      return c.json(
        await container
          .resolve('conversationReadsService')
          .progress(c.get('platformAccount')!, target),
      )
    },
  )
  h.post(
    '/channels/:channelId/read',
    zValidator('param', route),
    zValidator('json', room.extend({ messageId: id })),
    async (c) => {
      const { messageId, ...options } = c.req.valid('json')
      const target = { ...c.req.valid('param'), ...options }
      return c.json(
        await container
          .resolve('conversationReadsService')
          .progress(c.get('platformAccount')!, target, messageId),
      )
    },
  )
  const files = '/channels/:channelId/messages/attachments'
  h.post(files, zValidator('param', route), async (c) => {
    const { channelId } = c.req.valid('param')
    const session = c.get('platformAccount')!
    const access = await container.resolve('channelAccessService').lookup(channelId, session.userId)
    if (!access.ok || access.channel?.isArchived) throw apiError('CONVERSATION_NOT_FOUND', 404)
    return receiveMessageFile(
      c.req.raw,
      fileMessage,
      async ({ clientId, threadId, ...input }, upload) => {
        const message = await sendAndNotify(
          container,
          c,
          channelId,
          input,
          access.channel?.kind,
          threadId,
          { clientId, upload },
        )
        return c.json(message, 201)
      },
    )
  })
  h.get(
    '/channels/:channelId/messages/:messageId/attachments/:attachmentId',
    zValidator('param', route.extend({ messageId: id, attachmentId: id })),
    async (c) => {
      return conversationFile(
        container.resolve('db'),
        c.get('platformAccount')!,
        c.req.valid('param'),
        c.req.method === 'HEAD',
      )
    },
  )
  return h
}
