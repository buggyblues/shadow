import type {
  ShadowChannel,
  ShadowChannelAccess,
  ShadowChannelBootstrap,
  ShadowChannelJoinRequestResult,
  ShadowChannelJoinRequestStatus,
  ShadowCreatePollInput,
  ShadowInteractiveActionInput,
  ShadowInteractiveActionResult,
  ShadowInteractiveState,
  ShadowMember,
  ShadowMentionSuggestion,
  ShadowMentionSuggestionTrigger,
  ShadowMessage,
  ShadowMessagePage,
  ShadowMessageMention,
  ShadowMessagePollSummary,
  ShadowPollVoteInput,
  ShadowPollVotersPage,
  ShadowThread,
  ShadowVoiceJoinResult,
  ShadowVoiceLeaveResult,
  ShadowVoiceRenewResult,
  ShadowVoiceState,
} from '../types'
import { RestTransport } from './transport'

export class MessagingMethods extends RestTransport {
  // ── Channels ──────────────────────────────────────────────────────────

  async getServerChannels(serverId: string): Promise<ShadowChannel[]> {
    return this.request<ShadowChannel[]>(`/api/servers/${serverId}/channels`)
  }

  /** Create a channel as a Space member. Management of existing channels remains admin-only. */
  async createChannel(
    serverId: string,
    data: { name: string; type?: string; description?: string; isPrivate?: boolean },
  ): Promise<ShadowChannel> {
    const { description, ...rest } = data
    const body = { ...rest, ...(description !== undefined ? { topic: description } : {}) }
    const ch = await this.request<Record<string, unknown>>(`/api/servers/${serverId}/channels`, {
      method: 'POST',
      body: JSON.stringify(body),
    })
    return { ...ch, description: ch.topic } as unknown as ShadowChannel
  }

  async getChannel(channelId: string): Promise<ShadowChannel> {
    const ch = await this.request<Record<string, unknown>>(`/api/channels/${channelId}`)
    return { ...ch, description: ch.topic } as unknown as ShadowChannel
  }

  async getChannelBootstrap(
    channelId: string,
    options?: { messagesLimit?: number },
  ): Promise<ShadowChannelBootstrap> {
    const params = new URLSearchParams()
    if (options?.messagesLimit) params.set('messagesLimit', String(options.messagesLimit))
    const query = params.toString()
    return this.request<ShadowChannelBootstrap>(
      `/api/channels/${channelId}/bootstrap${query ? `?${query}` : ''}`,
    )
  }

  async getChannelAccess(channelId: string): Promise<ShadowChannelAccess> {
    return this.request<ShadowChannelAccess>(`/api/channels/${channelId}/access`)
  }

  async getChannelMembers(channelId: string): Promise<ShadowMember[]> {
    return this.request(`/api/channels/${channelId}/members`)
  }

  async updateChannel(
    channelId: string,
    data: { name?: string; description?: string | null },
  ): Promise<ShadowChannel> {
    const { description, ...rest } = data
    const body = { ...rest, ...(description !== undefined ? { topic: description } : {}) }
    const ch = await this.request<Record<string, unknown>>(`/api/channels/${channelId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    })
    return { ...ch, description: ch.topic } as unknown as ShadowChannel
  }

  async deleteChannel(channelId: string): Promise<{ success: boolean }> {
    return this.request(`/api/channels/${channelId}`, { method: 'DELETE' })
  }

  async reorderChannels(serverId: string, channelIds: string[]): Promise<{ success: boolean }> {
    return this.request(`/api/servers/${serverId}/channels/positions`, {
      method: 'PATCH',
      body: JSON.stringify({ channelIds }),
    })
  }

  async addChannelMember(channelId: string, userId: string): Promise<{ success: boolean }> {
    return this.request(`/api/channels/${channelId}/members`, {
      method: 'POST',
      body: JSON.stringify({ userId }),
    })
  }

  async requestChannelAccess(channelId: string): Promise<ShadowChannelJoinRequestResult> {
    return this.request<ShadowChannelJoinRequestResult>(
      `/api/channels/${channelId}/join-requests`,
      {
        method: 'POST',
      },
    )
  }

  async reviewChannelJoinRequest(
    requestId: string,
    status: Exclude<ShadowChannelJoinRequestStatus, 'pending'>,
  ): Promise<{ ok: boolean }> {
    return this.request(`/api/channel-join-requests/${requestId}`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    })
  }

  async removeChannelMember(channelId: string, userId: string): Promise<{ success: boolean }> {
    return this.request(`/api/channels/${channelId}/members/${userId}`, { method: 'DELETE' })
  }

  async getVoiceState(channelId: string): Promise<ShadowVoiceState> {
    return this.request<ShadowVoiceState>(`/api/channels/${channelId}/voice/state`)
  }

  async joinVoiceChannel(
    channelId: string,
    options?: { clientId?: string | null; muted?: boolean; deafened?: boolean },
  ): Promise<ShadowVoiceJoinResult> {
    return this.request<ShadowVoiceJoinResult>(`/api/channels/${channelId}/voice/join`, {
      method: 'POST',
      body: JSON.stringify(options ?? {}),
    })
  }

  async renewVoiceCredentials(
    channelId: string,
    options?: { clientId?: string | null },
  ): Promise<ShadowVoiceRenewResult> {
    return this.request<ShadowVoiceRenewResult>(`/api/channels/${channelId}/voice/renew`, {
      method: 'POST',
      body: JSON.stringify(options ?? {}),
    })
  }

  async leaveVoiceChannel(
    channelId: string,
    options?: { clientId?: string | null },
  ): Promise<ShadowVoiceLeaveResult> {
    return this.request<ShadowVoiceLeaveResult>(`/api/channels/${channelId}/voice/leave`, {
      method: 'POST',
      body: JSON.stringify(options ?? {}),
    })
  }

  async updateVoiceState(
    channelId: string,
    data: {
      clientId?: string | null
      muted?: boolean
      deafened?: boolean
      speaking?: boolean
      screenSharing?: boolean
    },
  ): Promise<{ participant: unknown; state: ShadowVoiceState }> {
    return this.request(`/api/channels/${channelId}/voice/state`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    })
  }

  // ── Messages ──────────────────────────────────────────────────────────

  async sendMessage(
    channelId: string,
    content: string,
    opts?: {
      threadId?: string
      replyToId?: string
      mentions?: ShadowMessageMention[]
      metadata?: Record<string, unknown>
      attachments?: { filename: string; url: string; contentType: string; size: number }[]
    },
  ): Promise<ShadowMessage> {
    return this.request<ShadowMessage>(`/api/channels/${channelId}/messages`, {
      method: 'POST',
      body: JSON.stringify({
        content,
        ...(opts?.threadId ? { threadId: opts.threadId } : {}),
        ...(opts?.replyToId ? { replyToId: opts.replyToId } : {}),
        ...(opts?.mentions ? { mentions: opts.mentions } : {}),
        ...(opts?.metadata ? { metadata: opts.metadata } : {}),
        ...(opts?.attachments ? { attachments: opts.attachments } : {}),
      }),
    })
  }

  async suggestMentions(input: {
    channelId: string
    trigger: ShadowMentionSuggestionTrigger
    query?: string
    limit?: number
  }): Promise<{ suggestions: ShadowMentionSuggestion[] }> {
    const params = new URLSearchParams({
      channelId: input.channelId,
      trigger: input.trigger,
    })
    if (input.query) params.set('q', input.query)
    if (input.limit) params.set('limit', String(input.limit))
    return this.request(`/api/mentions/suggest?${params}`)
  }

  async resolveMentions(input: {
    channelId: string
    content: string
    mentions?: ShadowMessageMention[]
  }): Promise<{ mentions: ShadowMessageMention[] }> {
    return this.request('/api/mentions/resolve', {
      method: 'POST',
      body: JSON.stringify(input),
    })
  }

  async getMessages(
    channelId: string,
    limit = 50,
    cursor?: string,
  ): Promise<{ messages: ShadowMessage[]; hasMore: boolean }> {
    const params = new URLSearchParams({ limit: String(limit) })
    if (cursor) params.set('cursor', cursor)
    return this.request<{ messages: ShadowMessage[]; hasMore: boolean }>(
      `/api/channels/${channelId}/messages?${params}`,
    )
  }

  async getMessagesAround(
    channelId: string,
    messageId: string,
    limit = 50,
  ): Promise<{ messages: ShadowMessage[]; hasMore: boolean }> {
    const params = new URLSearchParams({ limit: String(limit) })
    return this.request<{ messages: ShadowMessage[]; hasMore: boolean }>(
      `/api/channels/${channelId}/messages/around/${messageId}?${params}`,
    )
  }

  async getMessage(messageId: string): Promise<ShadowMessage> {
    return this.request(`/api/messages/${messageId}`)
  }

  async createPoll(channelId: string, input: ShadowCreatePollInput): Promise<ShadowMessage> {
    return this.request<ShadowMessage>(`/api/channels/${channelId}/polls`, {
      method: 'POST',
      body: JSON.stringify({
        ...input,
        answers: input.answers.map((answer) =>
          typeof answer === 'string' ? { text: answer } : answer,
        ),
      }),
    })
  }

  async getPoll(messageId: string): Promise<ShadowMessagePollSummary> {
    return this.request<ShadowMessagePollSummary>(`/api/messages/${messageId}/poll`)
  }

  async votePoll(messageId: string, input: ShadowPollVoteInput): Promise<ShadowMessagePollSummary> {
    return this.request<ShadowMessagePollSummary>(`/api/messages/${messageId}/poll/votes`, {
      method: 'POST',
      body: JSON.stringify(input),
    })
  }

  async removePollVote(messageId: string): Promise<ShadowMessagePollSummary> {
    return this.request<ShadowMessagePollSummary>(`/api/messages/${messageId}/poll/votes`, {
      method: 'DELETE',
    })
  }

  async endPoll(messageId: string): Promise<ShadowMessagePollSummary> {
    return this.request<ShadowMessagePollSummary>(`/api/messages/${messageId}/poll/end`, {
      method: 'POST',
    })
  }

  async getPollVoters(
    messageId: string,
    optionId: string,
    options: { limit?: number; cursor?: string } = {},
  ): Promise<ShadowPollVotersPage> {
    const params = new URLSearchParams()
    if (options.limit) params.set('limit', String(options.limit))
    if (options.cursor) params.set('cursor', options.cursor)
    const query = params.toString()
    return this.request<ShadowPollVotersPage>(
      `/api/messages/${messageId}/poll/options/${optionId}/voters${query ? `?${query}` : ''}`,
    )
  }

  async submitInteractiveAction(
    messageId: string,
    input: ShadowInteractiveActionInput,
  ): Promise<ShadowInteractiveActionResult> {
    return this.request<ShadowInteractiveActionResult>(`/api/messages/${messageId}/interactive`, {
      method: 'POST',
      body: JSON.stringify(input),
    })
  }

  async getInteractiveState(messageId: string, blockId?: string): Promise<ShadowInteractiveState> {
    const params = new URLSearchParams()
    if (blockId) params.set('blockId', blockId)
    const query = params.toString()
    return this.request<ShadowInteractiveState>(
      `/api/messages/${messageId}/interactive-state${query ? `?${query}` : ''}`,
    )
  }

  async editMessage(messageId: string, content: string): Promise<ShadowMessage> {
    return this.request<ShadowMessage>(`/api/messages/${messageId}`, {
      method: 'PATCH',
      body: JSON.stringify({ content }),
    })
  }

  async deleteMessage(messageId: string): Promise<void> {
    await this.request<{ success: boolean }>(`/api/messages/${messageId}`, {
      method: 'DELETE',
    })
  }

  // ── Pins ──────────────────────────────────────────────────────────────

  async pinMessage(channelId: string, messageId: string): Promise<ShadowMessage> {
    return this.request(`/api/channels/${channelId}/pins/${messageId}`, { method: 'PUT' })
  }

  async unpinMessage(channelId: string, messageId: string): Promise<ShadowMessage> {
    return this.request(`/api/channels/${channelId}/pins/${messageId}`, { method: 'DELETE' })
  }

  async getPinnedMessages(
    channelId: string,
    options: { limit?: number; offset?: number } = {},
  ): Promise<ShadowMessagePage> {
    const params = new URLSearchParams()
    if (options.limit !== undefined) params.set('limit', String(options.limit))
    if (options.offset !== undefined) params.set('offset', String(options.offset))
    return this.request(`/api/channels/${channelId}/pins?${params}`)
  }

  // ── Reactions ─────────────────────────────────────────────────────────

  async addReaction(messageId: string, emoji: string): Promise<void> {
    await this.request(`/api/messages/${messageId}/reactions`, {
      method: 'POST',
      body: JSON.stringify({ emoji }),
    })
  }

  async removeReaction(messageId: string, emoji: string): Promise<void> {
    await this.request(`/api/messages/${messageId}/reactions/${encodeURIComponent(emoji)}`, {
      method: 'DELETE',
    })
  }

  async getReactions(
    messageId: string,
  ): Promise<{ emoji: string; count: number; userIds: string[] }[]> {
    return this.request(`/api/messages/${messageId}/reactions`)
  }

  // ── Threads ───────────────────────────────────────────────────────────

  async listThreads(channelId: string): Promise<ShadowThread[]> {
    return this.request(`/api/channels/${channelId}/threads`)
  }

  async ensureMessageThread(messageId: string, data?: { name?: string }): Promise<ShadowThread> {
    return this.request(`/api/messages/${messageId}/thread`, {
      method: 'POST',
      body: JSON.stringify(data ?? {}),
    })
  }

  async createThread(
    channelId: string,
    name: string,
    parentMessageId: string,
  ): Promise<{ id: string; name: string }> {
    return this.request(`/api/channels/${channelId}/threads`, {
      method: 'POST',
      body: JSON.stringify({ name, parentMessageId }),
    })
  }

  async getThread(threadId: string): Promise<ShadowThread> {
    return this.request(`/api/threads/${threadId}`)
  }

  async updateThread(threadId: string, data: { name?: string }): Promise<ShadowThread> {
    return this.request(`/api/threads/${threadId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    })
  }

  async deleteThread(threadId: string): Promise<{ success: boolean }> {
    return this.request(`/api/threads/${threadId}`, { method: 'DELETE' })
  }

  async getThreadMessages(threadId: string, limit = 50, cursor?: string): Promise<ShadowMessage[]> {
    const params = new URLSearchParams({ limit: String(limit) })
    if (cursor) params.set('cursor', cursor)
    return this.request<ShadowMessage[]>(`/api/threads/${threadId}/messages?${params}`)
  }

  async sendToThread(
    threadId: string,
    content: string,
    options?: {
      replyToId?: string
      metadata?: Record<string, unknown>
      mentions?: ShadowMessageMention[]
    },
  ): Promise<ShadowMessage> {
    return this.request<ShadowMessage>(`/api/threads/${threadId}/messages`, {
      method: 'POST',
      body: JSON.stringify({
        content,
        ...(options?.replyToId ? { replyToId: options.replyToId } : {}),
        ...(options?.mentions ? { mentions: options.mentions } : {}),
        ...(options?.metadata ? { metadata: options.metadata } : {}),
      }),
    })
  }

  // ── Direct channels ──────────────────────────────────────────────────

  async createDirectChannel(userId: string): Promise<ShadowChannel> {
    return this.request('/api/channels/dm', {
      method: 'POST',
      body: JSON.stringify({ userId }),
    })
  }

  async listDirectChannels(): Promise<ShadowChannel[]> {
    return this.request('/api/channels/dm')
  }

  // ── Channel Archive ───────────────────────────────────────────────────

  async archiveChannel(channelId: string, reason?: string): Promise<Record<string, unknown>> {
    return this.request(`/api/channels/${channelId}/archive`, {
      method: 'POST',
      body: JSON.stringify(reason ? { reason } : {}),
    })
  }

  async unarchiveChannel(channelId: string): Promise<Record<string, unknown>> {
    return this.request(`/api/channels/${channelId}/unarchive`, { method: 'POST' })
  }

  async getArchivedChannels(serverId: string): Promise<Record<string, unknown>[]> {
    return this.request(`/api/servers/${serverId}/channels/archived`)
  }
}
