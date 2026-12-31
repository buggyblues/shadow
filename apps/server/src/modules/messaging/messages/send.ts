import type { MessageSubmission } from '../data/message-submissions'
import { prepareAttachment } from '../services/conversation-files'
import type { MessageUpload } from '../../storage/services/message-files'
import { zValidator } from '@hono/zod-validator'
import type { AppContainer } from '../../../bootstrap/services'
import { sendMessageSchema } from '../validation/message.schema'
import {
  hasOAuthLinkCards,
  emitNewMessageEvent,
  emitThreadEvent,
  emitThreadEventById,
  getChannelAccess,
} from './shared'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import type { SendMessageInput } from '../validation/message.schema'

export function registerMessageSend(messageHandler: Hono, container: AppContainer) {
  // POST /api/channels/:channelId/messages
  messageHandler.post(
    '/channels/:channelId/messages',
    zValidator('json', sendMessageSchema),
    async (c) => {
      const channelId = c.req.param('channelId')
      const input = c.req.valid('json')
      const user = c.get('user')
      if (hasOAuthLinkCards(input.metadata)) {
        return c.json({ ok: false, error: 'OAuth link cards must be sent through OAuth APIs' }, 400)
      }
      const access = await getChannelAccess(container, channelId, user.userId)
      if (!access.ok) return c.json({ ok: false, error: access.error }, access.status)
      const message = await sendAndNotify(container, c, channelId, input, access.channel?.kind)
      return c.json(message, 201)
    },
  )
}

// Notify only a newly committed message. Both JSON and multipart
// submissions use the same preparation, reply checks and event fanout.
export async function sendAndNotify(
  container: AppContainer,
  c: Context,
  channelId: string,
  input: SendMessageInput,
  channelKind: 'dm' | 'server' | 'project' | undefined,
  threadId?: string,
  file?: { clientId: string; upload: MessageUpload },
) {
  const session = c.get('platformAccount')
  const authorId = c.get('firstPartyBusiness') ? session!.userId : c.get('user').userId
  const clientId = file
    ? file.clientId
    : c.get('firstPartyBusiness')
      ? z
          .string()
          .uuid()
          .optional()
          .parse((await c.req.json()).clientId)
      : undefined
  const submission =
    session && c.get('firstPartyBusiness')
      ? {
          clientId,
          upload: file ? prepareAttachment(file.upload) : undefined,
          sessionId: session.sessionId,
          content: input.content,
          cards: input.metadata?.cards?.map((card) => [card.offerId, card.skuId ?? null]),
          replyToId: input.replyToId,
          threadId,
        }
      : undefined
  return publishMessage(container, channelId, authorId, input, channelKind, threadId, submission)
}

// The transport supplies the authenticated actor. Preparation, thread routing,
// receipts and fanout stay identical for HTTP and Socket.IO.
export async function publishMessage(
  container: AppContainer,
  channelId: string,
  authorId: string,
  input: SendMessageInput,
  channelKind: 'dm' | 'server' | 'project' | undefined,
  threadId?: string,
  submission?: MessageSubmission,
) {
  const messageService = container.resolve('messageService')
  const prepared = await container
    .resolve('mentionService')
    .prepareMessageInput(channelId, authorId, input)
  const metadata = await container
    .resolve('commerceCardService')
    .normalizeMessageMetadata(
      prepared.metadata as Record<string, unknown> | undefined,
      { kind: 'channel', channelId },
      Boolean(submission),
    )
  const messageInput = threadId
    ? {
        threadId,
        content: prepared.content,
        replyToId: prepared.replyToId,
        mentions: prepared.mentions,
        metadata,
      }
    : { ...prepared, metadata }
  const { message, created } = await messageService.submit(
    channelId,
    authorId,
    messageInput,
    submission,
    Boolean(threadId),
  )
  if (!created) return message
  if (threadId) {
    emitNewMessageEvent(container, message)
    await emitThreadEventById(container, 'thread:updated', threadId)
    return message
  }
  if (message.threadId) {
    await emitThreadEventById(container, 'thread:updated', message.threadId)
  }
  const autoThread = await messageService.tryEnsureMultiBotMentionThread(message, authorId, {
    channelKind,
  })
  if (autoThread) {
    emitThreadEvent(container, 'thread:created', autoThread)
  }
  let directPeer: { id: string } | null = null
  if (channelKind === 'dm') {
    try {
      const channelService = container.resolve('channelService')
      directPeer = await channelService.findDirectPeer(channelId, authorId)
    } catch {
      /* direct peer fanout is best-effort */
    }
  }

  // Emit WS event so all connected clients (including bots) see the message.
  // Direct message peers also receive it through their user room so a newly
  // started Bot does not miss the first DM while joining the channel room.
  emitNewMessageEvent(container, message, { directPeerId: directPeer?.id })

  return message
}
