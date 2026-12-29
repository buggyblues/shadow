import type { InteractiveActionInput } from './validation/message.schema'
import {
  MessageContext,
  buildSubmittedInteractiveState,
  buildInteractiveState,
} from './message-context'

export class MessageHistory extends MessageContext {
  async getByChannelId(channelId: string, limit?: number, cursor?: string, viewerUserId?: string) {
    const result = await this.deps.messageDao.findByChannelId(channelId, limit, cursor)
    const messages = this.resolveAuthorAvatars(result.messages)
    if (!viewerUserId) return { ...result, messages }
    const messagesWithInteractiveState = await this.attachInteractiveStates(messages, viewerUserId)
    return {
      ...result,
      messages:
        (await this.deps.voiceMessageService?.enrichMessagesForViewer(
          messagesWithInteractiveState,
          viewerUserId,
        )) ?? messagesWithInteractiveState,
    }
  }

  async getById(id: string, viewerUserId?: string) {
    const message = await this.deps.messageDao.findById(id)
    if (!message || !viewerUserId) return message
    const attachments = await this.deps.messageDao.getAttachments(id)
    const [messageWithInteractiveState] = await this.attachInteractiveStates(
      [{ ...message, attachments }],
      viewerUserId,
    )
    const [messageWithVoiceState] =
      (await this.deps.voiceMessageService?.enrichMessagesForViewer(
        messageWithInteractiveState ? [messageWithInteractiveState] : [],
        viewerUserId,
      )) ?? []
    return messageWithVoiceState ?? messageWithInteractiveState ?? message
  }

  async getWindowAroundMessage(
    channelId: string,
    messageId: string,
    limit?: number,
    viewerUserId?: string,
  ) {
    const result = await this.deps.messageDao.findWindowAroundMessage(channelId, messageId, limit)
    if (!result) return null
    const messages = this.resolveAuthorAvatars(result.messages)
    if (!viewerUserId) return { ...result, messages }
    const messagesWithInteractiveState = await this.attachInteractiveStates(messages, viewerUserId)
    return {
      ...result,
      messages:
        (await this.deps.voiceMessageService?.enrichMessagesForViewer(
          messagesWithInteractiveState,
          viewerUserId,
        )) ?? messagesWithInteractiveState,
    }
  }

  async getInteractiveSubmission(sourceMessageId: string, blockId: string, userId: string) {
    return this.deps.messageDao.findInteractiveSubmission(sourceMessageId, blockId, userId)
  }

  async getInteractiveState(sourceMessageId: string, blockId: string, userId: string) {
    const submission = await this.deps.messageDao.findInteractiveSubmission(
      sourceMessageId,
      blockId,
      userId,
    )
    return submission
      ? buildSubmittedInteractiveState(submission)
      : buildInteractiveState(sourceMessageId, blockId)
  }

  async createInteractiveSubmission(
    sourceMessageId: string,
    blockId: string,
    userId: string,
    input: Pick<InteractiveActionInput, 'actionId' | 'values'> & { value: string },
  ) {
    return this.deps.messageDao.createInteractiveSubmission({
      sourceMessageId,
      blockId,
      userId,
      actionId: input.actionId,
      value: input.value,
      values: input.values,
    })
  }

  async updateInteractiveSubmissionResponse(submissionId: string, responseMessageId: string) {
    return this.deps.messageDao.updateInteractiveSubmissionResponse(submissionId, responseMessageId)
  }
}
