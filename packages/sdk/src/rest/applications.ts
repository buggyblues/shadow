import type {
  ShadowSpaceAppLaunchChannel,
  ShadowSpaceAppLaunchCreatePollInput,
  ShadowSpaceAppLaunchCreatePollResult,
  ShadowSpaceAppLaunchEnsureChannelInput,
  ShadowSpaceAppLaunchEnsureChannelResult,
} from '../space-app'
import type {
  ShadowAddSpaceBotsResult,
  ShadowMember,
  ShadowServer,
  ShadowServerJoinRequestResult,
  ShadowServerJoinRequestStatus,
  ShadowSpaceAppApprovalMode,
  ShadowSpaceAppCatalogEntry,
  ShadowSpaceAppCommandConsent,
  ShadowSpaceAppDiscovery,
  ShadowSpaceAppInstallation,
  ShadowSpaceAppLaunchContext,
  ShadowSpaceAppManifest,
  ShadowSpaceAppSkillDocument,
  ShadowSpaceAppSummary,
  ShadowSpaceAppTokenIntrospection,
} from '../types'
import { RestTransport } from './transport'
import { sanitizeErrorBody } from './transport'

export class ApplicationsMethods extends RestTransport {
  // ── Space Apps ───────────────────────────────────────────

  async listSpaceApps(serverIdOrSlug: string): Promise<ShadowSpaceAppInstallation[]> {
    return this.request(`/api/servers/${serverIdOrSlug}/space-apps`)
  }

  async listSpaceAppSummaries(serverIdOrSlug: string): Promise<ShadowSpaceAppSummary[]> {
    return this.request(`/api/servers/${serverIdOrSlug}/space-apps?summary=1`)
  }

  async listSpaceAppCatalog(serverIdOrSlug: string): Promise<ShadowSpaceAppCatalogEntry[]> {
    return this.request(`/api/servers/${serverIdOrSlug}/space-apps/catalog`)
  }

  async discoverSpaceApp(
    serverIdOrSlug: string,
    data: {
      manifestUrl?: string
      manifest?: ShadowSpaceAppManifest
    },
  ): Promise<ShadowSpaceAppDiscovery> {
    return this.request(`/api/servers/${serverIdOrSlug}/space-apps/discover`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async installSpaceApp(
    serverIdOrSlug: string,
    data: {
      manifestUrl?: string
      manifest?: ShadowSpaceAppManifest
    },
  ): Promise<ShadowSpaceAppInstallation> {
    return this.request(`/api/servers/${serverIdOrSlug}/space-apps`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async installSpaceAppFromCatalog(
    serverIdOrSlug: string,
    catalogEntryId: string,
    data: Record<string, never> = {},
  ): Promise<ShadowSpaceAppInstallation> {
    return this.request(
      `/api/servers/${serverIdOrSlug}/space-apps/catalog/${encodeURIComponent(catalogEntryId)}/install`,
      {
        method: 'POST',
        body: JSON.stringify(data),
      },
    )
  }

  async getSpaceApp(
    serverIdOrSlug: string,
    appKey: string,
  ): Promise<ShadowSpaceAppInstallation & { grants?: Record<string, unknown>[] }> {
    return this.request(`/api/servers/${serverIdOrSlug}/space-apps/${encodeURIComponent(appKey)}`)
  }

  async deleteSpaceApp(serverIdOrSlug: string, appKey: string): Promise<{ ok: boolean }> {
    return this.request(`/api/servers/${serverIdOrSlug}/space-apps/${encodeURIComponent(appKey)}`, {
      method: 'DELETE',
    })
  }

  async grantSpaceAppToBot(
    serverIdOrSlug: string,
    appKey: string,
    data: {
      botId: string
      permissions: string[]
      resourceRules?: Record<string, unknown>
      approvalMode?: ShadowSpaceAppApprovalMode
      expiresAt?: string
    },
  ): Promise<Record<string, unknown>> {
    return this.request(
      `/api/servers/${serverIdOrSlug}/space-apps/${encodeURIComponent(appKey)}/grants`,
      {
        method: 'POST',
        body: JSON.stringify(data),
      },
    )
  }

  async updateSpaceAppAccessPolicy(
    serverIdOrSlug: string,
    appKey: string,
    data: {
      defaultPermissions: string[]
      defaultApprovalMode?: ShadowSpaceAppApprovalMode
    },
  ): Promise<ShadowSpaceAppInstallation & { grants?: Record<string, unknown>[] }> {
    return this.request(
      `/api/servers/${serverIdOrSlug}/space-apps/${encodeURIComponent(appKey)}/access-policy`,
      {
        method: 'PATCH',
        body: JSON.stringify(data),
      },
    )
  }

  async approveSpaceAppCommand(
    serverIdOrSlug: string,
    appKey: string,
    data: {
      commandName: string
      botId?: string
      remember?: boolean
    },
  ): Promise<{ ok: true; consent: ShadowSpaceAppCommandConsent }> {
    return this.request(
      `/api/servers/${serverIdOrSlug}/space-apps/${encodeURIComponent(appKey)}/approvals`,
      {
        method: 'POST',
        body: JSON.stringify(data),
      },
    )
  }

  async getSpaceAppSkills(
    serverIdOrSlug: string,
    appKey: string,
  ): Promise<ShadowSpaceAppSkillDocument> {
    return this.request(
      `/api/servers/${serverIdOrSlug}/space-apps/${encodeURIComponent(appKey)}/skills`,
    )
  }

  async createSpaceAppLaunch(
    serverIdOrSlug: string,
    appKey: string,
  ): Promise<ShadowSpaceAppLaunchContext> {
    return this.request(
      `/api/servers/${serverIdOrSlug}/space-apps/${encodeURIComponent(appKey)}/launch`,
      {
        method: 'POST',
      },
    )
  }

  async listSpaceAppLaunchMembers(
    serverIdOrSlug: string,
    appKey: string,
    launchToken: string,
  ): Promise<{
    members: Array<{
      id?: string
      userId?: string
      username?: string | null
      displayName?: string | null
      avatarUrl?: string | null
      role?: string
      kind?: string
      isBot?: boolean
    }>
  }> {
    const url = `${this.baseUrl}/api/servers/${serverIdOrSlug}/space-apps/${encodeURIComponent(
      appKey,
    )}/launch/members`
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${launchToken}` },
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      const message = sanitizeErrorBody(body)
      throw new Error(`Shadow API GET /launch/members failed (${res.status}): ${message}`)
    }
    return res.json()
  }

  async listSpaceAppLaunchChannels(
    serverIdOrSlug: string,
    appKey: string,
    launchToken: string,
  ): Promise<{ channels: ShadowSpaceAppLaunchChannel[] }> {
    const url = `${this.baseUrl}/api/servers/${encodeURIComponent(
      serverIdOrSlug,
    )}/space-apps/${encodeURIComponent(appKey)}/launch/channels`
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${launchToken}` },
    })
    if (!response.ok) {
      const message = sanitizeErrorBody(await response.text().catch(() => ''))
      throw new Error(`Shadow API GET /launch/channels failed (${response.status}): ${message}`)
    }
    return response.json()
  }

  async getSpaceAppLaunchMessage(
    serverIdOrSlug: string,
    appKey: string,
    launchToken: string,
    messageId: string,
  ): Promise<Record<string, unknown>> {
    const url = `${this.baseUrl}/api/servers/${encodeURIComponent(
      serverIdOrSlug,
    )}/space-apps/${encodeURIComponent(appKey)}/launch/messages/${encodeURIComponent(messageId)}`
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${launchToken}` },
    })
    if (!response.ok) {
      const message = sanitizeErrorBody(await response.text().catch(() => ''))
      throw new Error(`Shadow API GET /launch/messages/:id failed (${response.status}): ${message}`)
    }
    return response.json()
  }

  async ensureSpaceAppLaunchChannel(
    serverIdOrSlug: string,
    appKey: string,
    launchToken: string,
    input: ShadowSpaceAppLaunchEnsureChannelInput,
  ): Promise<ShadowSpaceAppLaunchEnsureChannelResult> {
    const url = `${this.baseUrl}/api/servers/${serverIdOrSlug}/space-apps/${encodeURIComponent(
      appKey,
    )}/launch/channels/ensure`
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${launchToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(input),
    })
    if (!response.ok) {
      const message = sanitizeErrorBody(await response.text().catch(() => ''))
      throw new Error(
        `Shadow API POST /launch/channels/ensure failed (${response.status}): ${message}`,
      )
    }
    return response.json()
  }

  async createSpaceAppLaunchPoll(
    serverIdOrSlug: string,
    appKey: string,
    launchToken: string,
    input: ShadowSpaceAppLaunchCreatePollInput,
  ): Promise<ShadowSpaceAppLaunchCreatePollResult> {
    const url = `${this.baseUrl}/api/servers/${serverIdOrSlug}/space-apps/${encodeURIComponent(
      appKey,
    )}/launch/polls`
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${launchToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        ...input,
        answers: input.answers.map((answer) =>
          typeof answer === 'string' ? { text: answer } : answer,
        ),
      }),
    })
    if (!response.ok) {
      const message = sanitizeErrorBody(await response.text().catch(() => ''))
      throw new Error(`Shadow API POST /launch/polls failed (${response.status}): ${message}`)
    }
    return response.json()
  }

  async introspectSpaceAppToken(token: string): Promise<ShadowSpaceAppTokenIntrospection> {
    const url = `${this.baseUrl}/api/space-apps/commands/introspect`
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      const message = sanitizeErrorBody(body)
      throw new Error(
        `Shadow API POST /space-apps/commands/introspect failed (${res.status}): ${message}`,
      )
    }
    return (await res.json()) as ShadowSpaceAppTokenIntrospection
  }

  async callSpaceAppCommand(
    serverIdOrSlug: string,
    appKey: string,
    commandName: string,
    data?: {
      input?: unknown
      channelId?: string
    },
  ): Promise<unknown> {
    return this.request(
      `/api/servers/${serverIdOrSlug}/space-apps/${encodeURIComponent(appKey)}/commands/${encodeURIComponent(
        commandName,
      )}`,
      {
        method: 'POST',
        body: JSON.stringify(data ?? {}),
      },
    )
  }

  async callSpaceAppCommandMultipart(
    serverIdOrSlug: string,
    appKey: string,
    commandName: string,
    data: {
      input?: unknown
      channelId?: string
      file: Blob
      filename: string
      field?: string
    },
  ): Promise<unknown> {
    const form = new FormData()
    form.set('input', JSON.stringify(data.input ?? {}))
    if (data.channelId) form.set('channelId', data.channelId)
    form.set(data.field ?? 'file', data.file, data.filename)
    return this.request(
      `/api/servers/${serverIdOrSlug}/space-apps/${encodeURIComponent(appKey)}/commands/${encodeURIComponent(
        commandName,
      )}`,
      {
        method: 'POST',
        body: form,
      },
    )
  }

  async updateServer(
    serverIdOrSlug: string,
    data: {
      name?: string
      description?: string | null
      slug?: string | null
      isPublic?: boolean
      wallpaperType?: 'image' | 'html' | null
      wallpaperUrl?: null
      wallpaperWorkspaceFileId?: string | null
      wallpaperInteractive?: boolean
    },
  ): Promise<ShadowServer> {
    return this.request(`/api/servers/${serverIdOrSlug}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    })
  }

  async deleteServer(serverId: string): Promise<{ ok: true }> {
    return this.request(`/api/servers/${serverId}`, { method: 'DELETE' })
  }

  async joinServer(serverId: string, inviteCode: string): Promise<ShadowServer> {
    return this.request(`/api/servers/${serverId}/join`, {
      method: 'POST',
      body: JSON.stringify({ inviteCode }),
    })
  }

  async requestServerAccess(serverIdOrSlug: string): Promise<ShadowServerJoinRequestResult> {
    return this.request<ShadowServerJoinRequestResult>(
      `/api/servers/${serverIdOrSlug}/join-requests`,
      {
        method: 'POST',
      },
    )
  }

  async reviewServerJoinRequest(
    requestId: string,
    status: Exclude<ShadowServerJoinRequestStatus, 'pending'>,
  ): Promise<{ ok: boolean }> {
    return this.request(`/api/servers/join-requests/${requestId}`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    })
  }

  async leaveServer(serverId: string): Promise<{ ok: true }> {
    return this.request(`/api/servers/${serverId}/leave`, { method: 'POST' })
  }

  async getMembers(serverId: string): Promise<ShadowMember[]> {
    return this.request(`/api/servers/${serverId}/members`)
  }

  async updateMember(
    serverId: string,
    userId: string,
    data: { role?: string },
  ): Promise<ShadowMember> {
    return this.request(`/api/servers/${serverId}/members/${userId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    })
  }

  async kickMember(serverId: string, userId: string): Promise<{ ok: true }> {
    return this.request(`/api/servers/${serverId}/members/${userId}`, { method: 'DELETE' })
  }

  async regenerateInviteCode(serverId: string): Promise<{ inviteCode: string }> {
    return this.request(`/api/servers/${serverId}/invite/regenerate`, { method: 'POST' })
  }

  /** Add owned or actively rented Bots to a Space. Available to every Space member. */
  async addSpaceBots(serverId: string, botIds: string[]): Promise<ShadowAddSpaceBotsResult> {
    return this.request(`/api/servers/${serverId}/bots`, {
      method: 'POST',
      body: JSON.stringify({ botIds }),
    })
  }
}
