import type { MessageMention } from '@shadowob/shared'
import type { MessageMetadata } from '../../db/schema/messages'
import type { CreateThreadInput, UpdateThreadInput } from './validation/message.schema'
import { MessageContext } from './message-context'

function mentionedBotUserIds(mentions: MessageMention[]) {
  const ids = new Set<string>()
  for (const mention of mentions) {
    if (mention.kind !== 'bot' && !(mention.kind === 'user' && mention.isBot)) continue
    const userId = mention.userId ?? mention.targetId
    if (userId) ids.add(userId)
  }
  return [...ids]
}

function botDiscussionThreadName(content: string) {
  const preview = content.replace(/\s+/g, ' ').trim().slice(0, 80)
  return preview || 'Bot discussion'
}
export class MessageThreads extends MessageContext {
  // Threads
  async createThread(channelId: string, userId: string, input: CreateThreadInput) {
    const message = await this.deps.messageDao.findById(input.parentMessageId)
    if (!message) {
      throw Object.assign(new Error('Parent message not found'), { status: 404 })
    }
    if (message.channelId !== channelId) {
      throw Object.assign(new Error('Parent message does not belong to this channel'), {
        status: 400,
      })
    }

    return this.ensureThreadForMessage(input.parentMessageId, userId, { name: input.name })
  }

  async ensureThreadForMessage(
    parentMessageId: string,
    userId: string,
    input: { name?: string } = {},
  ) {
    const message = await this.deps.messageDao.findById(parentMessageId)
    if (!message) {
      throw Object.assign(new Error('Parent message not found'), { status: 404 })
    }
    if (message.threadId) {
      throw Object.assign(new Error('Cannot create a thread from a thread message'), {
        status: 400,
      })
    }

    const thread =
      (await this.deps.messageDao.findThreadByParentMessageId(parentMessageId)) ??
      (await this.deps.messageDao.createThread({
        name: input.name?.trim().slice(0, 100) || 'Thread',
        channelId: message.channelId,
        parentMessageId,
        creatorId: userId,
      }))

    if (!thread) {
      throw Object.assign(new Error('Failed to create thread'), { status: 500 })
    }
    await this.deps.messageDao.moveRepliesToThread(parentMessageId, thread.id)
    return thread
  }

  async tryEnsureMultiBotMentionThread(
    message: {
      id: string
      content: string
      channelId?: string | null
      threadId?: string | null
      metadata?: MessageMetadata | Record<string, unknown> | null
    },
    authorId: string,
    input: { channelKind?: string | null } = {},
  ) {
    if (message.threadId) return null

    let channelKind = input.channelKind
    if (channelKind === undefined && message.channelId) {
      channelKind = (await this.deps.channelDao?.findById(message.channelId))?.kind ?? null
    }
    if (channelKind === 'dm') return null

    const mentions = Array.isArray(message.metadata?.mentions)
      ? (message.metadata.mentions as MessageMention[])
      : []
    if (mentionedBotUserIds(mentions).length < 2) return null

    try {
      return await this.ensureThreadForMessage(message.id, authorId, {
        name: botDiscussionThreadName(message.content),
      })
    } catch (err) {
      this.deps.logger?.warn?.(
        { err, messageId: message.id, channelId: message.channelId },
        'Failed to ensure multi-Bot mention thread',
      )
      return null
    }
  }

  async getThreadsByChannelId(channelId: string) {
    return this.deps.messageDao.findThreadsByChannelId(channelId)
  }

  async getThread(threadId: string) {
    const thread = await this.deps.messageDao.findThreadById(threadId)
    if (!thread) {
      throw Object.assign(new Error('Thread not found'), { status: 404 })
    }
    return thread
  }

  async updateThread(threadId: string, userId: string, input: UpdateThreadInput) {
    const thread = await this.deps.messageDao.findThreadById(threadId)
    if (!thread) {
      throw Object.assign(new Error('Thread not found'), { status: 404 })
    }
    if (thread.creatorId !== userId) {
      throw Object.assign(new Error('Can only update your own threads'), { status: 403 })
    }
    return this.deps.messageDao.updateThread(threadId, input)
  }

  async deleteThread(threadId: string, userId: string) {
    const thread = await this.deps.messageDao.findThreadById(threadId)
    if (!thread) {
      throw Object.assign(new Error('Thread not found'), { status: 404 })
    }
    if (thread.creatorId !== userId) {
      throw Object.assign(new Error('Can only delete your own threads'), { status: 403 })
    }
    await this.deps.messageDao.deleteThread(threadId)
  }

  async getThreadMessages(
    threadId: string,
    limit?: number,
    cursor?: string,
    viewerUserId?: string,
  ) {
    const messages = this.resolveAuthorAvatars(
      await this.deps.messageDao.findByThreadId(threadId, limit, cursor),
    )
    if (!viewerUserId) return messages
    const messagesWithInteractiveState = await this.attachInteractiveStates(messages, viewerUserId)
    return (
      (await this.deps.voiceMessageService?.enrichMessagesForViewer(
        messagesWithInteractiveState,
        viewerUserId,
      )) ?? messagesWithInteractiveState
    )
  }
}
