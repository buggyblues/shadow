import type {
  ShadowWidgetCatalogEntry,
  ShadowWidgetDataRequest,
  ShadowWidgetDataResponse,
} from '@shadowob/shared'
import type {
  ShadowContentDigestMode,
  ShadowContentFeedEventState,
  ShadowContentFeedKind,
  ShadowContentFeedPage,
  ShadowContentSubscription,
  ShadowContentSubscriptionPreferences,
  ShadowContentSubscriptionStatus,
  ShadowFriendship,
  ShadowInviteCode,
  ShadowMarketplaceCategoriesResponse,
  ShadowMarketplaceProductsResponse,
  ShadowMessagePage,
  ShadowJoinedServer,
  ShadowServer,
  ShadowServerAccess,
  ShadowServerDesktopLayout,
  ShadowSpaceAppCatalogEntry,
  ShadowSpaceAppDirectoryResponse,
} from '../types'
import { RestTransport } from './transport'

export class CommunityMethods extends RestTransport {
  // ── Servers ───────────────────────────────────────────────────────────

  async discoverServers(): Promise<ShadowServer[]> {
    return this.request('/api/servers/discover')
  }

  async getServerByInvite(
    inviteCode: string,
  ): Promise<Pick<ShadowServer, 'id' | 'name' | 'iconUrl'>> {
    return this.request(`/api/servers/invite/${encodeURIComponent(inviteCode)}`)
  }

  async createServer(data: {
    name: string
    slug?: string
    description?: string
    isPublic?: boolean
  }): Promise<ShadowServer & { inviteCode: string }> {
    return this.request('/api/servers', {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async listServers(): Promise<ShadowJoinedServer[]> {
    return this.request('/api/servers')
  }

  async getServer(serverIdOrSlug: string): Promise<ShadowServer> {
    return this.request(`/api/servers/${serverIdOrSlug}`)
  }

  async getServerAccess(serverIdOrSlug: string): Promise<ShadowServerAccess> {
    return this.request<ShadowServerAccess>(`/api/servers/${serverIdOrSlug}/access`)
  }

  async getServerDesktopLayout(serverIdOrSlug: string): Promise<ShadowServerDesktopLayout> {
    return this.request<ShadowServerDesktopLayout>(`/api/servers/${serverIdOrSlug}/desktop-layout`)
  }

  async updateServerDesktopLayout(
    serverIdOrSlug: string,
    layout: ShadowServerDesktopLayout,
  ): Promise<ShadowServerDesktopLayout> {
    return this.request<ShadowServerDesktopLayout>(
      `/api/servers/${serverIdOrSlug}/desktop-layout`,
      {
        method: 'PATCH',
        body: JSON.stringify(layout),
      },
    )
  }

  async listServerWidgets(serverIdOrSlug: string): Promise<ShadowWidgetCatalogEntry[]> {
    return this.request(`/api/servers/${serverIdOrSlug}/widgets`)
  }

  async getServerWidgetData(
    serverIdOrSlug: string,
    sourceId: string,
    input: ShadowWidgetDataRequest = {},
  ): Promise<ShadowWidgetDataResponse> {
    return this.request(
      `/api/servers/${serverIdOrSlug}/widgets/${encodeURIComponent(sourceId)}/data`,
      { method: 'POST', body: JSON.stringify(input) },
    )
  }

  // ── Search ────────────────────────────────────────────────────────────

  async searchMessages(query: {
    q: string
    serverId?: string
    channelId?: string
    authorId?: string
    hasAttachment?: boolean
    limit?: number
    offset?: number
  }): Promise<ShadowMessagePage> {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(query))
      if (value !== undefined) params.set(key, String(value))
    return this.request(`/api/search/messages?${params}`)
  }

  // ── Invites ───────────────────────────────────────────────────────────

  async listInvites(): Promise<ShadowInviteCode[]> {
    return this.request('/api/invite-codes')
  }

  async createInvites(count: number, note?: string): Promise<ShadowInviteCode[]> {
    return this.request('/api/invite-codes', {
      method: 'POST',
      body: JSON.stringify({ count, ...(note ? { note } : {}) }),
    })
  }

  async deactivateInvite(inviteId: string): Promise<ShadowInviteCode> {
    return this.request(`/api/invite-codes/${inviteId}/deactivate`, { method: 'PATCH' })
  }

  async deleteInvite(inviteId: string): Promise<{ ok: true }> {
    return this.request(`/api/invite-codes/${inviteId}`, { method: 'DELETE' })
  }

  // ── Friendships ───────────────────────────────────────────────────────

  async sendFriendRequest(userId: string): Promise<ShadowFriendship> {
    return this.request('/api/friends/request', {
      method: 'POST',
      body: JSON.stringify({ userId }),
    })
  }

  async acceptFriendRequest(requestId: string): Promise<ShadowFriendship> {
    return this.request(`/api/friends/${requestId}/accept`, { method: 'POST' })
  }

  async rejectFriendRequest(requestId: string): Promise<{ ok: true }> {
    return this.request(`/api/friends/${requestId}/reject`, { method: 'POST' })
  }

  async removeFriend(friendshipId: string): Promise<{ ok: true }> {
    return this.request(`/api/friends/${friendshipId}`, { method: 'DELETE' })
  }

  async listFriends(): Promise<ShadowFriendship[]> {
    return this.request('/api/friends')
  }

  async listPendingFriendRequests(): Promise<ShadowFriendship[]> {
    return this.request('/api/friends/pending')
  }

  async listSentFriendRequests(): Promise<ShadowFriendship[]> {
    return this.request('/api/friends/sent')
  }

  // ── Content Subscriptions / Feed ─────────────────────────────────────

  async listContentSubscriptions(params?: {
    serverId?: string
  }): Promise<ShadowContentSubscription[]> {
    const query = new URLSearchParams()
    if (params?.serverId) query.set('serverId', params.serverId)
    const suffix = query.toString()
    return this.request(`/api/content-subscriptions${suffix ? `?${suffix}` : ''}`)
  }

  async getContentSubscriptionDefaults(): Promise<ShadowContentSubscriptionPreferences> {
    return this.request('/api/content-subscriptions/defaults')
  }

  async updateContentSubscriptionDefaults(
    data: Partial<{
      includeKinds: ShadowContentFeedKind[]
      pushEnabled: boolean
      digestMode: ShadowContentDigestMode
    }>,
  ): Promise<ShadowContentSubscriptionPreferences> {
    return this.request('/api/content-subscriptions/defaults', {
      method: 'PATCH',
      body: JSON.stringify(data),
    })
  }

  async getChannelContentSubscription(
    channelId: string,
  ): Promise<ShadowContentSubscription | null> {
    return this.request(`/api/channels/${channelId}/content-subscription`)
  }

  async subscribeChannelContent(channelId: string): Promise<ShadowContentSubscription> {
    return this.request(`/api/channels/${channelId}/content-subscription`, {
      method: 'POST',
    })
  }

  async updateContentSubscription(
    id: string,
    data: Partial<{
      status: ShadowContentSubscriptionStatus
      includeKinds: ShadowContentFeedKind[]
      excludeMimeTypes: string[]
      minAttachmentSize: number | null
      maxAttachmentSize: number | null
      pushEnabled: boolean
      digestMode: ShadowContentDigestMode
      lastReadAt: string | null
      resetRules: boolean
    }>,
  ): Promise<ShadowContentSubscription> {
    return this.request(`/api/content-subscriptions/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    })
  }

  async deleteContentSubscription(id: string): Promise<{ ok: true }> {
    return this.request(`/api/content-subscriptions/${id}`, { method: 'DELETE' })
  }

  async getContentFeed(params?: {
    cursor?: string
    limit?: number
    kinds?: ShadowContentFeedKind[]
    channelId?: string
    serverId?: string
    unreadOnly?: boolean
    sort?: 'latest' | 'recommended'
  }): Promise<ShadowContentFeedPage> {
    const qs = new URLSearchParams()
    if (params?.cursor) qs.set('cursor', params.cursor)
    if (params?.limit != null) qs.set('limit', String(params.limit))
    if (params?.kinds?.length) qs.set('kinds', params.kinds.join(','))
    if (params?.channelId) qs.set('channelId', params.channelId)
    if (params?.serverId) qs.set('serverId', params.serverId)
    if (params?.unreadOnly) qs.set('unreadOnly', 'true')
    if (params?.sort) qs.set('sort', params.sort)
    const query = qs.toString()
    return this.request(`/api/content-feed${query ? `?${query}` : ''}`)
  }

  async recordContentFeedEvent(
    feedItemId: string,
    data: {
      state: ShadowContentFeedEventState
      lastPosition?: Record<string, unknown> | null
    },
  ): Promise<Record<string, unknown>> {
    return this.request(`/api/content-feed/${feedItemId}/events`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async markContentFeedRead(scope: {
    feedItemId?: string
    channelId?: string
    serverId?: string
    all?: boolean
  }): Promise<{ updated: number }> {
    return this.request('/api/content-feed/read-scope', {
      method: 'POST',
      body: JSON.stringify(scope),
    })
  }

  // ── Discover ──────────────────────────────────────────────────────────

  async discoverFeed(params?: {
    type?: 'all' | 'servers' | 'channels' | 'rentals'
    limit?: number
    offset?: number
  }): Promise<{ items: Record<string, unknown>[]; total: number; hasMore: boolean }> {
    const qs = new URLSearchParams()
    if (params?.type) qs.set('type', params.type)
    if (params?.limit) qs.set('limit', String(params.limit))
    if (params?.offset) qs.set('offset', String(params.offset))
    return this.request(`/api/discover/feed?${qs}`)
  }

  async discoverSearch(params: {
    q: string
    type?: 'all' | 'servers' | 'channels' | 'rentals'
    limit?: number
  }): Promise<{ items: Record<string, unknown>[]; total: number }> {
    const qs = new URLSearchParams({ q: params.q })
    if (params?.type) qs.set('type', params.type)
    if (params?.limit) qs.set('limit', String(params.limit))
    return this.request(`/api/discover/search?${qs}`)
  }

  async discoverCommerce(params?: {
    q?: string
    limit?: number
  }): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams()
    if (params?.q) qs.set('q', params.q)
    if (params?.limit) qs.set('limit', String(params.limit))
    const suffix = qs.toString()
    return this.request(`/api/discover/business${suffix ? `?${suffix}` : ''}`)
  }

  async discoverSpaceApps(params?: {
    q?: string
    limit?: number
    offset?: number
  }): Promise<ShadowSpaceAppDirectoryResponse> {
    const qs = new URLSearchParams()
    if (params?.q) qs.set('q', params.q)
    if (params?.limit) qs.set('limit', String(params.limit))
    if (params?.offset) qs.set('offset', String(params.offset))
    const suffix = qs.toString()
    return this.request(`/api/discover/space-apps${suffix ? `?${suffix}` : ''}`)
  }

  async getDiscoverSpaceApp(appKey: string): Promise<ShadowSpaceAppCatalogEntry> {
    return this.request(`/api/discover/space-apps/${encodeURIComponent(appKey)}`)
  }

  async discoverMarketplaceProducts(params?: {
    q?: string
    tag?: string
    category?: string
    scope?: 'server' | 'user'
    limit?: number
    offset?: number
  }): Promise<ShadowMarketplaceProductsResponse> {
    const qs = new URLSearchParams()
    if (params?.q) qs.set('q', params.q)
    if (params?.tag) qs.set('tag', params.tag)
    if (params?.category) qs.set('category', params.category)
    if (params?.scope) qs.set('scope', params.scope)
    if (params?.limit) qs.set('limit', String(params.limit))
    if (params?.offset) qs.set('offset', String(params.offset))
    const suffix = qs.toString()
    return this.request(`/api/discover/marketplace/products${suffix ? `?${suffix}` : ''}`)
  }

  async discoverMarketplaceCategories(params?: {
    q?: string
    limit?: number
  }): Promise<ShadowMarketplaceCategoriesResponse> {
    const qs = new URLSearchParams()
    if (params?.q) qs.set('q', params.q)
    if (params?.limit) qs.set('limit', String(params.limit))
    const suffix = qs.toString()
    return this.request(`/api/discover/marketplace/categories${suffix ? `?${suffix}` : ''}`)
  }

  async discoverBusinessHub(params?: {
    q?: string
    limit?: number
  }): Promise<Record<string, unknown>> {
    return this.discoverCommerce(params)
  }

  // ── Profile Comments ──────────────────────────────────────────────────

  async getProfileComments(
    profileUserId: string,
    params?: { limit?: number; offset?: number },
  ): Promise<Record<string, unknown>[]> {
    const qs = new URLSearchParams()
    if (params?.limit) qs.set('limit', String(params.limit))
    if (params?.offset) qs.set('offset', String(params.offset))
    return this.request(`/api/profile-comments/${profileUserId}?${qs}`)
  }

  async getProfileCommentStats(profileUserId: string): Promise<Record<string, unknown>> {
    return this.request(`/api/profile-comments/${profileUserId}/stats`)
  }

  async getCommentReplies(
    parentId: string,
    params?: { limit?: number; offset?: number },
  ): Promise<Record<string, unknown>[]> {
    const qs = new URLSearchParams()
    if (params?.limit) qs.set('limit', String(params.limit))
    if (params?.offset) qs.set('offset', String(params.offset))
    return this.request(`/api/profile-comments/replies/${parentId}?${qs}`)
  }

  async createProfileComment(data: {
    profileUserId: string
    content: string
    parentId?: string
  }): Promise<Record<string, unknown>> {
    return this.request('/api/profile-comments', {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async deleteProfileComment(commentId: string): Promise<{ ok: boolean }> {
    return this.request(`/api/profile-comments/${commentId}`, { method: 'DELETE' })
  }

  async addProfileCommentReaction(
    commentId: string,
    emoji: string,
  ): Promise<Record<string, unknown>> {
    return this.request(`/api/profile-comments/${commentId}/reactions`, {
      method: 'POST',
      body: JSON.stringify({ emoji }),
    })
  }

  async removeProfileCommentReaction(commentId: string, emoji: string): Promise<{ ok: boolean }> {
    return this.request(`/api/profile-comments/${commentId}/reactions`, {
      method: 'DELETE',
      body: JSON.stringify({ emoji }),
    })
  }
}
