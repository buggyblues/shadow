import type { Logger } from 'pino'
import type { AgentDao } from '../agents/data/agent.dao'
import type { AgentDashboardDao } from '../agents/data/agent-dashboard.dao'
import type { ChannelAccessService } from './services/channel-access.service'
import type { RentalService } from '../agents/services/rental.service'
import type { ChannelDao } from './data/channel.dao'
import type { MessageDao } from './data/message.dao'
import type { UserDao } from '../identity/data/user.dao'
import { resolveAvatarUrl } from '../../lib/avatar-url'
import type { ContentFeedService } from '../community/services/content-feed.service'
import type { MediaService } from '../storage/services/media.service'
import type { VoiceMessageService } from './services/voice-message.service'
import type { WorkspaceService } from '../storage/services/workspace.service'

type MessageWithMetadata = {
  id: string
  metadata?: Record<string, unknown> | null
}

type MessageAuthorWithAvatar = {
  avatarUrl: string | null
}

type InteractiveSubmissionRecord = NonNullable<
  Awaited<ReturnType<MessageDao['findInteractiveSubmission']>>
>

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function getInteractiveBlockId(message: MessageWithMetadata): string | null {
  const interactive = message.metadata?.interactive
  if (!isRecord(interactive)) return null
  const id = (interactive as Record<string, unknown>).id
  return typeof id === 'string' && id.trim() ? id : null
}

export function buildInteractiveState(sourceMessageId: string, blockId: string) {
  return {
    sourceMessageId,
    blockId,
    submitted: false,
  }
}

export function buildSubmittedInteractiveState(submission: InteractiveSubmissionRecord) {
  return {
    sourceMessageId: submission.sourceMessageId,
    blockId: submission.blockId,
    submitted: true,
    response: {
      blockId: submission.blockId,
      sourceMessageId: submission.sourceMessageId,
      actionId: submission.actionId,
      value: submission.value,
      ...(submission.values ? { values: submission.values } : {}),
      submissionId: submission.id,
      responseMessageId: submission.responseMessageId,
      submittedAt: submission.createdAt.toISOString(),
    },
  }
}
export type MessageDependencies = {
  messageDao: MessageDao
  userDao: UserDao
  channelDao: ChannelDao
  channelAccessService: Pick<ChannelAccessService, 'lookup'>
  rentalService: Pick<RentalService, 'recordRentalMessage'>
  agentDao: AgentDao
  agentDashboardDao: AgentDashboardDao
  workspaceService?: WorkspaceService
  voiceMessageService?: VoiceMessageService
  contentFeedService?: ContentFeedService
  mediaService?: Pick<MediaService, 'resolveMediaUrl'>
  logger?: Logger
}
export class MessageContext {
  constructor(protected readonly deps: MessageDependencies) {}

  protected resolveAuthorAvatar<T extends { author?: (MessageAuthorWithAvatar & object) | null }>(
    message: T,
  ): T {
    if (!message.author) return message
    return {
      ...message,
      author: {
        ...message.author,
        avatarUrl: resolveAvatarUrl(this.deps.mediaService, message.author.avatarUrl),
      },
    }
  }

  protected resolveAuthorAvatars<T extends { author?: (MessageAuthorWithAvatar & object) | null }>(
    messages: T[],
  ): T[] {
    return messages.map((message) => this.resolveAuthorAvatar(message))
  }

  protected async assertBotReplyCollaboration(input: {
    channelId: string
    authorId: string
    threadId?: string
    replyToId?: string
  }) {
    if (!input.replyToId) return
    if (input.threadId) return
    const [author, replyToMessage] = await Promise.all([
      this.deps.userDao.findById(input.authorId),
      this.deps.messageDao.findById(input.replyToId),
    ])
    if (!author?.isBot || !replyToMessage) return
    const replyToAuthor = await this.deps.userDao.findById(replyToMessage.authorId)
    if (!replyToAuthor?.isBot) return

    const [authorBot, replyToBot, channel] = await Promise.all([
      this.deps.agentDao?.findByUserId(input.authorId),
      this.deps.agentDao?.findByUserId(replyToMessage.authorId),
      this.deps.channelDao?.findById(input.channelId),
    ])
    if (!authorBot || !replyToBot || channel?.kind === 'dm') {
      return
    }
    throw Object.assign(new Error('Bot-to-Bot replies in the main channel must use a thread'), {
      status: 400,
    })
  }

  protected async attachInteractiveStates<T extends MessageWithMetadata>(
    messages: T[],
    viewerUserId: string,
  ): Promise<T[]> {
    const interactiveMessages = messages
      .map((message) => ({ message, blockId: getInteractiveBlockId(message) }))
      .filter((entry): entry is { message: T; blockId: string } => Boolean(entry.blockId))
    if (interactiveMessages.length === 0) return messages

    const submissions = await this.deps.messageDao.findInteractiveSubmissionsForSources(
      interactiveMessages.map((entry) => entry.message.id),
      viewerUserId,
    )
    if (submissions.length === 0) return messages

    const byKey = new Map(
      submissions.map((submission) => {
        return [`${submission.sourceMessageId}:${submission.blockId}`, submission] as const
      }),
    )

    return messages.map((message) => {
      const blockId = getInteractiveBlockId(message)
      if (!blockId) return message
      const submission = byKey.get(`${message.id}:${blockId}`)
      if (!submission) return message

      return {
        ...message,
        metadata: {
          ...(message.metadata ?? {}),
          interactiveState: buildSubmittedInteractiveState(submission),
        },
      }
    })
  }
}
