import type { ReactionInput } from './validation/message.schema'
import { MessageContext } from './message-context'

export class MessageEngagement extends MessageContext {
  async setPinned(channelId: string, messageId: string, userId: string, pinned: boolean) {
    const row = await this.deps.messageDao.setPinned(channelId, messageId, userId, pinned)
    if (!row)
      throw Object.assign(new Error('Message not found'), {
        status: 404,
        code: 'MESSAGE_NOT_FOUND',
      })
    return row
  }

  async getPinnedMessages(channelId: string, userId: string, limit: number, offset: number) {
    const rows = await this.deps.messageDao.findPinnedByChannelId(channelId, userId, limit, offset)
    return {
      messages: this.resolveAuthorAvatars(rows.slice(0, limit)),
      nextOffset: rows.length > limit ? offset + limit : null,
    }
  }

  // Reactions
  async addReaction(messageId: string, userId: string, input: ReactionInput) {
    const message = await this.deps.messageDao.findById(messageId)
    if (!message) {
      throw Object.assign(new Error('Message not found'), { status: 404 })
    }

    return this.deps.messageDao.addReaction(messageId, userId, input.emoji)
  }

  async removeReaction(messageId: string, userId: string, emoji: string) {
    await this.deps.messageDao.removeReaction(messageId, userId, emoji)
  }

  async getReactions(messageId: string) {
    const raw = await this.deps.messageDao.getReactions(messageId)
    // Group by emoji: { emoji, count, userIds }
    const grouped = new Map<string, { emoji: string; count: number; userIds: string[] }>()
    for (const r of raw) {
      const existing = grouped.get(r.emoji)
      if (existing) {
        existing.count++
        existing.userIds.push(r.userId)
      } else {
        grouped.set(r.emoji, { emoji: r.emoji, count: 1, userIds: [r.userId] })
      }
    }
    return Array.from(grouped.values())
  }
}
