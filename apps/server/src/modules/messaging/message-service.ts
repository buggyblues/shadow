import { apiError } from '../../lib/api-error'
import { directPeer } from './channel-policy'
import type { MessageSubmission } from './data/message-submissions'
import type { DatabaseTransaction } from '../../db'
import type { SendMessageInput, UpdateMessageInput } from './validation/message.schema'
import { MessageContext, isRecord, type MessageDependencies } from './message-context'
import { MessageAttachments, inferAttachmentKind } from './message-attachments'
import { MessageHistory } from './message-history'
import { MessageThreads } from './message-threads'
import { MessageEngagement } from './message-engagement'

function isPollCard(card: unknown) {
  return isRecord(card) && card.kind === 'poll' && typeof card.pollId === 'string'
}

function hasPollCard(metadata: unknown) {
  if (!isRecord(metadata)) return false
  const cards = metadata.cards
  return Array.isArray(cards) && cards.some(isPollCard)
}
export class MessageService extends MessageContext {
  private readonly attachments: MessageAttachments
  private readonly history: MessageHistory
  private readonly threads: MessageThreads
  private readonly engagement: MessageEngagement
  constructor(deps: MessageDependencies) {
    super(deps)
    this.attachments = new MessageAttachments(deps)
    this.history = new MessageHistory(deps)
    this.threads = new MessageThreads(deps)
    this.engagement = new MessageEngagement(deps)
  }

  // A delivery uses a verified service sender and no user-supplied message
  // options. Outgoing notifications must wait for the purchase job to commit.
  async recordDelivery(
    tx: DatabaseTransaction,
    channelId: string,
    authorId: string,
    input: { content: string; metadata?: Record<string, unknown> },
  ) {
    const message = await this.deps.messageDao.create({ ...input, channelId, authorId }, tx)
    if (!message) throw new Error('Delivery message was not recorded')
    await this.deps.channelDao.updateLastMessageAt(channelId, tx)
    return message
  }

  async send(channelId: string, authorId: string, input: SendMessageInput) {
    return (await this.submit(channelId, authorId, input)).message
  }

  async submit(
    channelId: string,
    authorId: string,
    input: SendMessageInput,
    request?: MessageSubmission,
    threadRoute = false,
  ) {
    let threadId = input.threadId
    const replyToId = input.replyToId
    if (!threadId && input.replyToId) {
      const replyTarget = await this.deps.messageDao.findById(input.replyToId)
      if (replyTarget?.channelId === channelId && replyTarget.threadId) {
        threadId = replyTarget.threadId
      }
    }
    if (threadId) {
      const thread = await this.deps.messageDao.findThreadById(threadId)
      if (!thread || thread.channelId !== channelId) {
        throw Object.assign(new Error('Thread not found'), { status: 404 })
      }
      if (thread.isArchived) {
        throw Object.assign(new Error('Thread is archived'), { status: 400 })
      }
    }

    const metadata =
      input.mentions && input.mentions.length > 0
        ? { ...(input.metadata ?? {}), mentions: input.mentions }
        : input.metadata
    await this.assertBotReplyCollaboration({
      channelId,
      authorId,
      threadId,
      replyToId,
    })
    // Both socket and HTTP sends pass through this transaction. Run
    // authorization and rental accounting once, after a successful claim.
    const data = {
      content: input.content,
      channelId,
      authorId,
      threadId,
      replyToId,
      metadata,
      authorizeWrite: async (tx: DatabaseTransaction) => {
        const access = await this.deps.channelAccessService.lookup(channelId, authorId, tx)
        if (access.channel?.kind !== 'dm') {
          if (!access.ok || !access.channel)
            throw apiError('CHANNEL_ACCESS_DENIED', access.status ?? 403)
          if (access.channel.isArchived) throw apiError('CHANNEL_ARCHIVED', 409)
          return
        }
        const peer = directPeer(access.channel, authorId)
        if (!access.ok || !peer || access.channel.isArchived)
          throw apiError('DIRECT_CHANNEL_UNAVAILABLE', 403)
        await this.deps.rentalService.recordRentalMessage(authorId, peer, tx)
      },
    }
    const { message, created } = request
      ? await this.deps.messageDao.submit(data, request)
      : { message: await this.deps.messageDao.create(data), created: true }
    if (!message) {
      throw Object.assign(new Error('Failed to create message'), { status: 500 })
    }

    // Explicit thread replies update their thread only, as in the full API.
    if (created && !threadRoute) {
      try {
        await this.deps.channelDao.updateLastMessageAt(channelId)
      } catch {
        // Non-critical: don't fail message creation if this fails
      }
    }

    if (threadId && created) {
      await this.deps.messageDao.touchThread(threadId)
    }

    // Create attachment records if provided (pre-uploaded files)
    if (created && input.attachments && input.attachments.length > 0) {
      for (const att of input.attachments) {
        const attachmentKind = inferAttachmentKind(att)
        const createdAttachment = await this.attachments.createAttachmentForMessage(
          message.id,
          channelId,
          att,
        )
        if (attachmentKind === 'voice' && this.deps.voiceMessageService) {
          if (att.transcriptText) {
            await this.deps.voiceMessageService.upsertTranscript({
              attachmentId: createdAttachment.id,
              userId: authorId,
              source: att.transcriptSource ?? 'client',
              text: att.transcriptText,
              language: att.transcriptLanguage,
            })
          } else if (this.deps.voiceMessageService.hasServerTranscriptProvider()) {
            await this.deps.voiceMessageService.requestServerTranscript({
              attachmentId: createdAttachment.id,
              userId: authorId,
              language: att.transcriptLanguage,
              waitForResult: true,
            })
          }
        }
      }
    }

    // Attach author info and attachments for broadcasting
    const user = await this.deps.userDao.findById(authorId)
    const messageAttachments =
      threadRoute && !request?.upload ? [] : await this.deps.messageDao.getAttachments(message.id)

    // Track message stats for Bot Dashboard if author is a bot
    if (created && !threadRoute && user?.isBot) {
      try {
        const agent = await this.deps.agentDao.findByUserId(authorId)
        if (agent) {
          const getDateString = (date: Date): string => date.toISOString().slice(0, 10)
          await this.deps.agentDashboardDao.incrementMessageCount(
            agent.id,
            getDateString(new Date()),
          )
          await this.deps.agentDashboardDao.incrementHourlyMessage(agent.id, new Date().getHours())
          await this.deps.agentDashboardDao.createEvent(agent.id, 'message', {
            preview: input.content.substring(0, 100),
            channelId,
            messageId: message.id,
          })
        }
      } catch (err) {
        // Non-critical: don't fail message creation if stats tracking fails
        // But log for monitoring
        this.deps.logger?.warn?.(
          { err, agentId: authorId, messageId: message.id },
          'Failed to track dashboard stats',
        )
      }
    }

    const responseMessage = this.resolveAuthorAvatar({
      ...message,
      author: user
        ? {
            id: user.id,
            username: user.username,
            displayName: user.displayName,
            avatarUrl: user.avatarUrl,
            status: user.status,
            isBot: user.isBot,
          }
        : null,
      attachments: messageAttachments,
    })
    const [enrichedResponseMessage] =
      (await this.deps.voiceMessageService?.enrichMessagesForViewer([responseMessage], authorId)) ??
      []

    if (
      created &&
      !threadRoute &&
      (messageAttachments.length || Array.isArray(message.metadata?.cards))
    )
      await this.refreshFeed(message.id, true)

    return {
      created,
      message: enrichedResponseMessage
        ? this.resolveAuthorAvatar(enrichedResponseMessage)
        : responseMessage,
    }
  }

  private async refreshFeed(messageId: string, emit = false) {
    try {
      await this.deps.contentFeedService?.indexMessage(messageId, { emit })
    } catch (error) {
      // A listing can backfill a missing projection. Never fail a committed send.
      this.deps.logger?.warn?.(
        { error: (error as Error).name, messageId },
        'Failed to index content feed item',
      )
    }
  }

  async update(id: string, userId: string, input: UpdateMessageInput, sessionId?: string) {
    const message = await this.deps.messageDao.findById(id)
    if (!message) {
      throw Object.assign(new Error('Message not found'), { status: 404 })
    }
    if (message.authorId !== userId) {
      throw Object.assign(new Error('Can only edit your own messages'), { status: 403 })
    }
    if (hasPollCard(message.metadata)) {
      throw Object.assign(new Error('Poll messages cannot be edited'), { status: 400 })
    }

    const updated = await this.deps.messageDao.updateById(id, userId, input.content, sessionId)
    if (!updated) throw Object.assign(new Error('Message not found'), { status: 404 })

    // Attach author info and attachments for broadcasting
    const user = await this.deps.userDao.findById(userId)
    const messageAttachments = await this.deps.messageDao.getAttachments(id)
    if (!updated.threadId && (messageAttachments.length || Array.isArray(updated.metadata?.cards)))
      await this.refreshFeed(id)
    return this.resolveAuthorAvatar({
      ...updated,
      author: user
        ? {
            id: user.id,
            username: user.username,
            displayName: user.displayName,
            avatarUrl: user.avatarUrl,
            status: user.status,
            isBot: user.isBot,
          }
        : null,
      attachments: messageAttachments,
    })
  }

  async delete(id: string, userId: string, sessionId?: string) {
    const message = await this.deps.messageDao.findById(id)
    if (!message) {
      throw Object.assign(new Error('Message not found'), { status: 404 })
    }
    if (message.authorId !== userId) {
      throw Object.assign(new Error('Can only delete your own messages'), { status: 403 })
    }

    await this.deps.messageDao.deleteById(id, userId, sessionId)
    return message
  }

  /** Delete a message by id without ownership check (caller must verify authorization). */
  async deleteById(id: string) {
    const message = await this.deps.messageDao.findById(id)
    if (!message) {
      throw Object.assign(new Error('Message not found'), { status: 404 })
    }
    await this.deps.messageDao.deleteById(id, message.authorId)
    return message
  }
  async createAttachmentForMessage(
    ...args: Parameters<MessageAttachments['createAttachmentForMessage']>
  ) {
    const attachment = await this.attachments.createAttachmentForMessage(...args)
    await this.refreshFeed(args[0])
    return attachment
  }
  getByChannelId(...args: Parameters<MessageHistory['getByChannelId']>) {
    return this.history.getByChannelId(...args)
  }
  getById(...args: Parameters<MessageHistory['getById']>) {
    return this.history.getById(...args)
  }
  getWindowAroundMessage(...args: Parameters<MessageHistory['getWindowAroundMessage']>) {
    return this.history.getWindowAroundMessage(...args)
  }
  getInteractiveSubmission(...args: Parameters<MessageHistory['getInteractiveSubmission']>) {
    return this.history.getInteractiveSubmission(...args)
  }
  getInteractiveState(...args: Parameters<MessageHistory['getInteractiveState']>) {
    return this.history.getInteractiveState(...args)
  }
  createInteractiveSubmission(...args: Parameters<MessageHistory['createInteractiveSubmission']>) {
    return this.history.createInteractiveSubmission(...args)
  }
  updateInteractiveSubmissionResponse(
    ...args: Parameters<MessageHistory['updateInteractiveSubmissionResponse']>
  ) {
    return this.history.updateInteractiveSubmissionResponse(...args)
  }
  createThread(...args: Parameters<MessageThreads['createThread']>) {
    return this.threads.createThread(...args)
  }
  ensureThreadForMessage(...args: Parameters<MessageThreads['ensureThreadForMessage']>) {
    return this.threads.ensureThreadForMessage(...args)
  }
  tryEnsureMultiBotMentionThread(
    ...args: Parameters<MessageThreads['tryEnsureMultiBotMentionThread']>
  ) {
    return this.threads.tryEnsureMultiBotMentionThread(...args)
  }
  getThreadsByChannelId(...args: Parameters<MessageThreads['getThreadsByChannelId']>) {
    return this.threads.getThreadsByChannelId(...args)
  }
  getThread(...args: Parameters<MessageThreads['getThread']>) {
    return this.threads.getThread(...args)
  }
  updateThread(...args: Parameters<MessageThreads['updateThread']>) {
    return this.threads.updateThread(...args)
  }
  deleteThread(...args: Parameters<MessageThreads['deleteThread']>) {
    return this.threads.deleteThread(...args)
  }
  async sendToThread(
    threadId: string,
    userId: string,
    input: Pick<SendMessageInput, 'content' | 'replyToId' | 'mentions' | 'metadata'>,
  ) {
    const thread = await this.threads.getThread(threadId)
    return (await this.submit(thread.channelId, userId, { ...input, threadId }, undefined, true))
      .message
  }
  getThreadMessages(...args: Parameters<MessageThreads['getThreadMessages']>) {
    return this.threads.getThreadMessages(...args)
  }
  setPinned(...args: Parameters<MessageEngagement['setPinned']>) {
    return this.engagement.setPinned(...args)
  }
  getPinnedMessages(...args: Parameters<MessageEngagement['getPinnedMessages']>) {
    return this.engagement.getPinnedMessages(...args)
  }
  addReaction(...args: Parameters<MessageEngagement['addReaction']>) {
    return this.engagement.addReaction(...args)
  }
  removeReaction(...args: Parameters<MessageEngagement['removeReaction']>) {
    return this.engagement.removeReaction(...args)
  }
  getReactions(...args: Parameters<MessageEngagement['getReactions']>) {
    return this.engagement.getReactions(...args)
  }
}
