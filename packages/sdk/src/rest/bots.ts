import type {
  BusinessBotCreate,
  BusinessBotChatAccess,
  BusinessBotUpdate,
  BusinessBotPolicy,
  BusinessBotPolicyChanges,
  BusinessBotPolicyQuery,
  BusinessRentalQuote,
  BusinessOwnedRentalListing,
  BusinessOwnedRentalListings,
  BusinessRentalOffer,
  BusinessRentalListings,
  BusinessRentalSearch,
  BusinessCreateRentalListing,
  BusinessUpdateRentalListing,
  BusinessSignRental,
  BusinessRentalContract,
  BusinessRentalContracts,
  BusinessRentalContractQuery,
  BusinessRentalDetails,
  BusinessRentalReport,
  BusinessFileRentalReport,
  BusinessTerminateRental,
  BusinessPageQuery,
  BusinessRentalUsagePage,
  BusinessReviewRentalUsage,
  BusinessRentalUsage,
  BusinessAction,
} from '../business'
import type {
  ShadowBotUsageSnapshotInput,
  ShadowBotView,
  ShadowChannelSlashCommand,
  ShadowModelProxyBilling,
  ShadowModelProxyChatCompletionRequest,
  ShadowModelProxyChatCompletionResponse,
  ShadowModelProxyModelsResponse,
  ShadowRemoteConfig,
  ShadowSlashCommand,
  ShadowTask,
} from '../types'
import { RestTransport } from './transport'

function rentalQuery(params: object) {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) for (const entry of value) query.append(key, String(entry))
    else if (value !== undefined && value !== null) query.set(key, String(value))
  }
  return query.size ? '?' + query : ''
}

export class BotsMethods extends RestTransport {
  // ── Official Model Proxy ──────────────────────────────────────────────

  async listOfficialModelProxyModels(): Promise<ShadowModelProxyModelsResponse> {
    return this.request('/api/ai/v1/models')
  }

  async getOfficialModelProxyBilling(): Promise<ShadowModelProxyBilling> {
    return this.request('/api/ai/v1/billing')
  }

  async createOfficialChatCompletion(
    data: ShadowModelProxyChatCompletionRequest,
  ): Promise<ShadowModelProxyChatCompletionResponse> {
    return this.request('/api/ai/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async createOfficialChatCompletionStream(
    data: ShadowModelProxyChatCompletionRequest,
  ): Promise<Response> {
    return this.requestRaw('/api/ai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...data, stream: true }),
    })
  }

  // ── Bots ────────────────────────────────────────────────────────────

  async listBots(options?: { includeRentals?: boolean }): Promise<ShadowBotView[]> {
    const params = new URLSearchParams()
    if (options?.includeRentals) params.set('includeRentals', 'true')
    const query = params.toString()
    return this.request(`/api/bots${query ? `?${query}` : ''}`)
  }

  /** Creation returns a profile. Issue a credential explicitly with rotateBotCredential. */
  async createBot(data: BusinessBotCreate): Promise<ShadowBotView> {
    return this.request('/api/bots', {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async getBot(botId: string): Promise<ShadowBotView> {
    return this.request(`/api/bots/${botId}`)
  }

  async getBotChatAccess(botId: string) {
    return this.request<BusinessBotChatAccess>(`/api/bots/${botId}/chat-access`)
  }

  async updateBot(botId: string, data: BusinessBotUpdate): Promise<ShadowBotView> {
    return this.request(`/api/bots/${botId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    })
  }

  async deleteBot(botId: string): Promise<{ ok: boolean }> {
    return this.request(`/api/bots/${botId}`, { method: 'DELETE' })
  }

  async getBotCredentialStatus(
    botId: string,
  ): Promise<{ active: boolean; issuedAt: string | null; expiresAt: string | null }> {
    return this.request(`/api/bots/${encodeURIComponent(botId)}/token`)
  }

  async revokeBotCredential(botId: string): Promise<{ ok: boolean }> {
    return this.request(`/api/bots/${encodeURIComponent(botId)}/token`, { method: 'DELETE' })
  }

  async rotateBotCredential(botId: string): Promise<{ token: string; expiresAt: string }> {
    return this.request(`/api/bots/${encodeURIComponent(botId)}/token`, { method: 'POST' })
  }

  async sendHeartbeat(botId: string): Promise<{ ok: boolean }> {
    return this.request(`/api/bots/${botId}/heartbeat`, {
      method: 'POST',
      body: JSON.stringify({}),
    })
  }

  async reportBotUsageSnapshot(
    botId: string,
    snapshot: ShadowBotUsageSnapshotInput,
  ): Promise<{ ok: boolean }> {
    return this.request(`/api/bots/${botId}/usage-snapshot`, {
      method: 'POST',
      body: JSON.stringify(snapshot),
    })
  }

  async getBotConfig(botId: string): Promise<ShadowRemoteConfig> {
    return this.request<ShadowRemoteConfig>(`/api/bots/${botId}/config`)
  }

  async updateBotSlashCommands(
    botId: string,
    commands: ShadowSlashCommand[],
  ): Promise<{ ok: boolean; commands: ShadowSlashCommand[] }> {
    return this.request(`/api/bots/${botId}/slash-commands`, {
      method: 'PUT',
      body: JSON.stringify({ commands }),
    })
  }

  async getBotSlashCommands(botId: string): Promise<{ commands: ShadowSlashCommand[] }> {
    return this.request<{ commands: ShadowSlashCommand[] }>(`/api/bots/${botId}/slash-commands`)
  }

  async listChannelSlashCommands(
    channelId: string,
  ): Promise<{ commands: ShadowChannelSlashCommand[] }> {
    return this.request<{ commands: ShadowChannelSlashCommand[] }>(
      `/api/channels/${channelId}/slash-commands`,
    )
  }

  // ── Bot Policies ────────────────────────────────────────────────────

  async listBotPolicies(id: string, query: BusinessBotPolicyQuery = {}) {
    const filter = query.serverId ? '?serverId=' + encodeURIComponent(query.serverId) : ''
    return this.request<BusinessBotPolicy[]>(
      `/api/bots/${encodeURIComponent(id)}/policies${filter}`,
    )
  }

  async getEffectiveBotPolicy(id: string, channelId: string) {
    return this.request<BusinessBotPolicy>(
      `/api/bots/${encodeURIComponent(id)}/policies/effective/${encodeURIComponent(channelId)}`,
    )
  }

  async updateBotPolicies(id: string, input: BusinessBotPolicyChanges) {
    return this.request<BusinessBotPolicy[]>(`/api/bots/${encodeURIComponent(id)}/policies`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    })
  }

  async deleteBotPolicy(id: string, policyId: string) {
    return this.request<BusinessAction>(
      `/api/bots/${encodeURIComponent(id)}/policies/${encodeURIComponent(policyId)}`,
      { method: 'DELETE' },
    )
  }

  // ── Marketplace / Rentals ─────────────────────────────────────────────

  async browseListings(
    params: Omit<BusinessRentalSearch, 'tags'> & { tags?: string[] } = {},
  ): Promise<BusinessRentalListings> {
    return this.request(`/api/marketplace/listings${rentalQuery(params)}`)
  }
  async getListing(listingId: string): Promise<BusinessRentalOffer> {
    return this.request(`/api/marketplace/listings/${listingId}`)
  }
  async listMyListings(params: BusinessPageQuery = {}): Promise<BusinessOwnedRentalListings> {
    return this.request(`/api/marketplace/my-listings${rentalQuery(params)}`)
  }
  async createListing(data: BusinessCreateRentalListing): Promise<BusinessOwnedRentalListing> {
    return this.request('/api/marketplace/listings', { method: 'POST', body: JSON.stringify(data) })
  }
  async updateListing(
    listingId: string,
    data: BusinessUpdateRentalListing,
  ): Promise<BusinessOwnedRentalListing> {
    return this.request(`/api/marketplace/listings/${listingId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    })
  }
  async deleteListing(listingId: string): Promise<BusinessAction> {
    return this.request(`/api/marketplace/listings/${listingId}`, { method: 'DELETE' })
  }
  async getRentalQuote(listingId: string, durationHours: number): Promise<BusinessRentalQuote> {
    return this.request(
      `/api/marketplace/listings/${listingId}/quote?durationHours=${durationHours}`,
    )
  }
  async signContract(data: BusinessSignRental): Promise<BusinessRentalContract> {
    if (data.agreedToTerms !== true) throw new Error('RENTAL_TERMS_REQUIRED')
    if (
      !Number.isInteger(data.durationHours) ||
      data.durationHours < 1 ||
      data.durationHours > 8760
    )
      throw new Error('RENTAL_INVALID_DURATION')
    if (!data.quoteId || !data.idempotencyKey) throw new Error('RENTAL_QUOTE_REQUIRED')
    return this.request('/api/marketplace/contracts', {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }
  async listContracts(params: BusinessRentalContractQuery = {}): Promise<BusinessRentalContracts> {
    return this.request(`/api/marketplace/contracts${rentalQuery(params)}`)
  }
  async getContract(contractId: string): Promise<BusinessRentalDetails> {
    return this.request(`/api/marketplace/contracts/${contractId}`)
  }
  async terminateContract(
    contractId: string,
    input: BusinessTerminateRental,
  ): Promise<BusinessRentalContract> {
    return this.request(`/api/marketplace/contracts/${contractId}/terminate`, {
      method: 'POST',
      body: JSON.stringify(input),
    })
  }
  async listRentalUsage(
    contractId: string,
    params: BusinessPageQuery = {},
  ): Promise<BusinessRentalUsagePage> {
    return this.request(`/api/marketplace/contracts/${contractId}/usage${rentalQuery(params)}`)
  }
  async reviewRentalUsage(
    contractId: string,
    usageId: string,
    input: BusinessReviewRentalUsage,
  ): Promise<BusinessRentalUsage> {
    return this.request(`/api/marketplace/contracts/${contractId}/usage/${usageId}/review`, {
      method: 'POST',
      body: JSON.stringify(input),
    })
  }

  async recordUsageSession(
    contractId: string,
    data: {
      durationMinutes: number
      startedAt: string
      endedAt?: string
      usageEventId?: string
      tokensConsumed?: number
    },
  ): Promise<{ success: boolean; id: string; billingStatus: string; totalCost: number }> {
    if (!data.startedAt) throw new Error('RENTAL_USAGE_START_REQUIRED')
    return this.request(`/api/marketplace/contracts/${contractId}/usage`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async reportViolation(
    contractId: string,
    data: BusinessFileRentalReport,
  ): Promise<BusinessRentalReport> {
    return this.request(`/api/marketplace/contracts/${contractId}/report`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  // ── Task Center ───────────────────────────────────────────────────────

  async getTaskCenter(): Promise<{ tasks: ShadowTask[] }> {
    return this.request('/api/tasks')
  }

  async claimTask(taskKey: string): Promise<{ success: boolean; reward: number }> {
    return this.request(`/api/tasks/${taskKey}/claim`, { method: 'POST' })
  }

  async getReferralSummary(): Promise<{ count: number; rewards: number }> {
    return this.request('/api/tasks/referral-summary')
  }

  async getRewardHistory(): Promise<{
    rewards: { amount: number; reason: string; createdAt: string }[]
  }> {
    return this.request('/api/tasks/rewards')
  }

  // ── Bot Dashboard ───────────────────────────────────────────────────

  async getBotDashboard(botId: string): Promise<Record<string, unknown>> {
    return this.request(`/api/bots/${botId}/dashboard`)
  }
}
