import type {
  ShadowAuthResponse,
  ShadowMembership,
  ShadowMessage,
  ShadowOAuthApp,
  ShadowOAuthConsent,
  ShadowOAuthLinkCard,
  ShadowOAuthToken,
  ShadowUser,
  ShadowUserMenuSummary,
} from '../types'
import { RestTransport } from './transport'

type OAuthAuthorizationApprovalInput = {
  clientId?: string
  client_id?: string
  redirectUri?: string
  redirect_uri?: string
  scope?: string
  state?: string
}

function oauthAuthorizationApprovalBody(data: OAuthAuthorizationApprovalInput) {
  return {
    clientId: data.clientId ?? data.client_id,
    redirectUri: data.redirectUri ?? data.redirect_uri,
    scope: data.scope ?? 'user:read',
    ...(data.state ? { state: data.state } : {}),
  }
}

export class IdentityMethods extends RestTransport {
  // ── Auth ──────────────────────────────────────────────────────────────

  async register(data: {
    email: string
    password: string
    username?: string
    displayName?: string
    inviteCode?: string
  }): Promise<ShadowAuthResponse> {
    return this.request('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async login(data: { email: string; password: string }): Promise<ShadowAuthResponse> {
    return this.request('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async startEmailLogin(data: { email: string; locale?: string }): Promise<{
    ok: true
    expiresIn: number
    devCode?: string
  }> {
    return this.request('/api/auth/email/start', {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async verifyEmailLogin(data: {
    email: string
    code: string
    displayName?: string
  }): Promise<ShadowAuthResponse> {
    return this.request('/api/auth/email/verify', {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async startPasswordReset(data: { email: string; locale?: string }): Promise<{
    ok: true
    expiresIn: number
    devToken?: string
  }> {
    return this.request('/api/auth/password-reset/start', {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async completePasswordReset(data: {
    token: string
    newPassword: string
    confirmPassword: string
  }): Promise<{ ok: boolean }> {
    return this.request('/api/auth/password-reset/complete', {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async refreshToken(refreshToken: string): Promise<{ accessToken: string; refreshToken: string }> {
    return this.request('/api/auth/refresh', {
      method: 'POST',
      body: JSON.stringify({ refreshToken }),
    })
  }

  async getMe(): Promise<ShadowUser> {
    return this.request('/api/auth/me')
  }

  async getUserMenuSummary(): Promise<ShadowUserMenuSummary> {
    return this.request('/api/auth/menu-summary')
  }

  async updateProfile(data: {
    displayName?: string
    avatarUrl?: string | null
  }): Promise<ShadowUser> {
    return this.request('/api/auth/me', {
      method: 'PATCH',
      body: JSON.stringify(data),
    })
  }

  async getMembership(): Promise<ShadowMembership> {
    return this.request('/api/membership/me')
  }

  async redeemInviteCode(code: string): Promise<ShadowMembership> {
    return this.request('/api/membership/redeem-invite', {
      method: 'POST',
      body: JSON.stringify({ code }),
    })
  }

  // ── Auth (extended) ───────────────────────────────────────────────────

  async getUserProfile(userId: string): Promise<ShadowUser> {
    return this.request(`/api/auth/users/${userId}`)
  }

  async listOAuthAccounts(): Promise<
    { id: string; provider: string; providerEmail: string | null; createdAt: string }[]
  > {
    return this.request('/api/auth/oauth/accounts')
  }

  /** Open the single-use launch URL in a browser. The issuing device must remain active. */
  async createOAuthConnectUrl(
    provider: 'google' | 'github',
    redirect?: string,
  ): Promise<{ url: string }> {
    return this.request(`/api/auth/oauth/${provider}/link`, {
      method: 'POST',
      body: JSON.stringify({ redirect }),
    })
  }

  async unlinkOAuthAccount(accountId: string): Promise<{ success: boolean; ok: boolean }> {
    return this.request(`/api/auth/oauth/accounts/${accountId}`, { method: 'DELETE' })
  }

  async listAuthSessions(): Promise<
    Array<{
      id: string
      deviceName: string | null
      userAgent: string | null
      ipAddress: string | null
      lastSeenAt: string
      createdAt: string
      revokedAt: string | null
      current: boolean
    }>
  > {
    return this.request('/api/auth/sessions')
  }

  async revokeAuthSession(sessionId: string): Promise<{ ok: boolean }> {
    return this.request(`/api/auth/sessions/${sessionId}`, { method: 'DELETE' })
  }

  async changePassword(data: {
    oldPassword: string
    newPassword: string
    confirmPassword?: string
  }): Promise<{ ok: boolean }> {
    return this.request('/api/auth/password', {
      method: 'PUT',
      body: JSON.stringify({
        oldPassword: data.oldPassword,
        newPassword: data.newPassword,
        confirmPassword: data.confirmPassword ?? data.newPassword,
      }),
    })
  }

  async getDashboard(): Promise<Record<string, unknown>> {
    return this.request('/api/auth/dashboard')
  }

  async loginWithGoogleIdToken(idToken: string): Promise<ShadowAuthResponse> {
    return this.request('/api/auth/google/id-token', {
      method: 'POST',
      body: JSON.stringify({ credential: idToken }),
    })
  }

  // ── OAuth Apps ────────────────────────────────────────────────────────

  async createOAuthApp(data: {
    name: string
    redirectUris: string[]
    scopes?: string[]
  }): Promise<ShadowOAuthApp> {
    return this.request('/api/oauth/apps', {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async listOAuthApps(): Promise<ShadowOAuthApp[]> {
    return this.request('/api/oauth/apps')
  }

  async updateOAuthApp(
    appId: string,
    data: { name?: string; redirectUris?: string[]; scopes?: string[] },
  ): Promise<ShadowOAuthApp> {
    return this.request(`/api/oauth/apps/${appId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    })
  }

  async deleteOAuthApp(appId: string): Promise<{ success: boolean }> {
    return this.request(`/api/oauth/apps/${appId}`, { method: 'DELETE' })
  }

  async resetOAuthAppSecret(appId: string): Promise<{ clientSecret: string }> {
    return this.request(`/api/oauth/apps/${appId}/reset-secret`, { method: 'POST' })
  }

  async getOAuthAuthorization(params: {
    client_id: string
    redirect_uri: string
    scope?: string
    state?: string
  }): Promise<{ app: ShadowOAuthApp }> {
    const qs = new URLSearchParams(params)
    return this.request(`/api/oauth/authorize?${qs}`)
  }

  async approveOAuthAuthorization(
    data: OAuthAuthorizationApprovalInput,
  ): Promise<{ redirectUrl: string }> {
    return this.request('/api/oauth/authorize', {
      method: 'POST',
      body: JSON.stringify(oauthAuthorizationApprovalBody(data)),
    })
  }

  async approveOAuthAuthorizationSilently(
    data: OAuthAuthorizationApprovalInput,
  ): Promise<{ redirectUrl: string }> {
    return this.request('/api/oauth/authorize/silent', {
      method: 'POST',
      body: JSON.stringify(oauthAuthorizationApprovalBody(data)),
    })
  }

  async exchangeOAuthToken(data: {
    grant_type: 'authorization_code' | 'refresh_token'
    code?: string
    refresh_token?: string
    client_id: string
    client_secret: string
    redirect_uri?: string
  }): Promise<ShadowOAuthToken> {
    return this.request('/api/oauth/token', {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async listOAuthConsents(): Promise<ShadowOAuthConsent[]> {
    return this.request('/api/oauth/consents')
  }

  async revokeOAuthConsent(appId: string): Promise<{ success: boolean }> {
    return this.request('/api/oauth/revoke', {
      method: 'POST',
      body: JSON.stringify({ appId }),
    })
  }

  async sendOAuthChannelMessage(
    channelId: string,
    content: string,
    opts?: {
      metadata?: {
        cards?: ShadowOAuthLinkCard[]
      }
    },
  ): Promise<ShadowMessage> {
    return this.request<ShadowMessage>(`/api/oauth/channels/${channelId}/messages`, {
      method: 'POST',
      body: JSON.stringify({
        content,
        ...(opts?.metadata ? { metadata: opts.metadata } : {}),
      }),
    })
  }

  async sendOAuthBotMessage(
    botId: string,
    data: {
      channelId: string
      content: string
      metadata?: {
        cards?: ShadowOAuthLinkCard[]
      }
    },
  ): Promise<ShadowMessage> {
    return this.request<ShadowMessage>(`/api/oauth/bots/${botId}/messages`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  // ── API Tokens ────────────────────────────────────────────────────────

  async createApiToken(data: { name: string; scope?: string; expiresInDays?: number }): Promise<{
    id: string
    name: string
    token: string
    scope?: string
    expiresAt?: string | null
    createdAt: string
  }> {
    return this.request('/api/tokens', {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async listApiTokens(): Promise<
    { id: string; name: string; scope?: string; expiresAt?: string | null; createdAt: string }[]
  > {
    return this.request('/api/tokens')
  }

  async deleteApiToken(tokenId: string): Promise<{ ok: boolean }> {
    return this.request(`/api/tokens/${tokenId}`, { method: 'DELETE' })
  }
}
