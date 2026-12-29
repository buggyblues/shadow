import type { AuthService } from '../../identity/services/auth.service'
import { z } from 'zod'
import type { Database } from '../../../db'
import type { OAuthAccountDao } from '../data/oauth-account.dao'
import type { UserDao } from '../../identity/data/user.dao'
import type { UserSessionDevice } from '../../identity/data/user-session.dao'
import type { AccountCredentials } from '../../identity/services/account-credentials'
import type { SafeHttpClient } from '../../../infrastructure/safe-http-client'
import { resolveAvatarUrl } from '../../../lib/avatar-url'
import { apiError } from '../../../lib/api-error'
import type { MediaService } from '../../storage/services/media.service'
import type { MembershipService } from '../../membership/services/membership.service'
import { SignInChallenges } from './signin-challenges'
import {
  AccountConflict,
  type ExternalProfile,
  OAuthClients,
  type Provider,
  configuredProviders,
  digest,
  opaque,
  providerName,
  resolveExternalAccount,
} from './platform-federation'

const origin = () => new URL(process.env.OAUTH_BASE_URL ?? 'http://localhost:3000').origin
type Link = {
  provider: Provider
  userId: string
  sessionId: string
  redirect: string
  expires: number
}
type Intent = {
  provider: Provider
  browser: string
  verifier: string
  redirect: string
  inviteCode?: string
  link?: Link
  expires: number
}
type OAuthCallbackResult =
  | {
      mode: 'login'
      accessToken: string
      refreshToken: string
      redirect: string
      inviteCode?: string
    }
  | { mode: 'link'; redirect: string; provider: string }

export function externalWebPath(redirect: string | undefined, fallback: string) {
  if (!redirect?.startsWith('/app') || redirect.length > 2048 || /[\\\r\n\t]/.test(redirect))
    return fallback
  const url = new URL(redirect, origin())
  if (url.pathname !== '/app' && !url.pathname.startsWith('/app/')) return fallback
  return url.pathname + url.search + url.hash
}

function providerFor(name: string) {
  const parsed = providerName.safeParse(name)
  if (!parsed.success) throw apiError('INVALID_PROVIDER')
  return parsed.data
}
const invalidFlow = () => apiError('INVALID_FLOW')

export class ExternalOAuthService {
  constructor(
    private deps: {
      db: Database
      oauthAccountDao: OAuthAccountDao
      userDao: UserDao
      accountCredentials: AccountCredentials
      membershipService: MembershipService
      mediaService?: Pick<MediaService, 'resolveMediaUrl'> &
        Partial<Pick<MediaService, 'resolveAvatarUrl'>>
      authService: Pick<AuthService, 'provision'>
      safeHttpClient: SafeHttpClient
    },
  ) {}

  private clients(provider: Provider) {
    const keys = configuredProviders()
    if (!keys[provider]) throw apiError('PROVIDER_NOT_CONFIGURED', 501)
    return new OAuthClients(
      origin(),
      keys,
      (url, init) => this.deps.safeHttpClient.fetch(String(url), init, { maxRedirects: 0 }),
      'web',
    )
  }
  private get links() {
    return new SignInChallenges<Link>(this.deps.db, 'link', origin())
  }
  private get intents() {
    return new SignInChallenges<Intent>(this.deps.db, 'browser', origin())
  }

  // Bearer clients can launch their link in a different browser. Only that
  // browser can complete the callback and the originating device must still be active.
  async getLinkAuthorizeUrl(
    name: string,
    userId: string,
    sessionId: string,
    redirectPath?: string,
  ) {
    const provider = providerFor(name)
    this.clients(provider)
    const key = opaque()
    const issued = await this.links.issue(key, {
      userId,
      sessionId,
      provider,
      redirect: externalWebPath(redirectPath, '/app/settings/account'),
      expires: Date.now() + 600000,
    })
    if (!issued) throw apiError('BUSY', 429)
    return origin() + '/api/auth/oauth/' + provider + '?start=' + key
  }

  async begin(name: string, start?: string, redirectPath?: string, inviteCode?: string) {
    const provider = providerFor(name)
    const clients = this.clients(provider)
    const link =
      start === undefined ? undefined : await this.links.take(start, (r) => r.provider === provider)
    if (start !== undefined && !link) throw invalidFlow()
    const state = opaque(),
      verifier = opaque(),
      browser = opaque()
    const issued = await this.intents.issue(state, {
      provider,
      verifier,
      browser: digest(browser),
      link,
      redirect: link?.redirect ?? externalWebPath(redirectPath, '/app/settings'),
      inviteCode: link ? undefined : inviteCode?.trim().slice(0, 64),
      expires: link?.expires ?? Date.now() + 600000,
    })
    if (!issued) throw apiError('BUSY', 429)
    return { url: clients.authorize({ provider, state, verifier }), browser }
  }

  async handleCallback(
    name: string,
    code: string,
    state?: string,
    device?: UserSessionDevice,
    browser?: string,
  ): Promise<OAuthCallbackResult> {
    const provider = providerFor(name)
    if (!state || !browser || !code || code.length > 4096) throw invalidFlow()
    const intent = await this.intents.take(
      state,
      (r) => r.provider === provider && r.browser === digest(browser),
    )
    if (!intent) throw invalidFlow()
    const profile = await this.clients(provider).exchange(
      { provider, state, verifier: intent.verifier },
      code,
    )
    if (intent.expires <= Date.now()) throw invalidFlow()
    const { link, redirect, inviteCode } = intent
    if (link) {
      await resolveExternalAccount(this.deps.db, profile, link)
      return { mode: 'link', provider, redirect }
    }
    const { accessToken, refreshToken } = await this.login(profile, device)
    return { mode: 'login', accessToken, refreshToken, redirect, inviteCode }
  }

  async handleGoogleIdToken(credential: string, device?: UserSessionDevice) {
    const clientId = process.env.GOOGLE_CLIENT_ID?.trim()
    if (!clientId) throw apiError('PROVIDER_NOT_CONFIGURED', 501)
    const result = await this.deps.safeHttpClient.fetch(
      'https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(credential),
      { redirect: 'error', signal: AbortSignal.timeout(12000) },
      { maxRedirects: 0 },
    )
    const info = z
      .object({
        aud: z.literal(clientId),
        sub: z.string().trim().min(1).max(255),
        email: z.string().email().max(255),
        email_verified: z.union([z.literal(true), z.literal('true')]),
        name: z.string().optional(),
      })
      .safeParse(result.ok ? await result.json().catch(() => null) : null)
    if (!info.success) throw apiError('INVALID_GOOGLE_CREDENTIAL', 401)
    const { sub, email, name } = info.data
    const { user, accessToken, refreshToken } = await this.login(
      {
        provider: 'google',
        subject: sub,
        email,
        name: name || email.split('@')[0]!,
      },
      device,
    )
    return {
      accessToken,
      refreshToken,
      user: {
        id: user.id,
        email: user.email,
        username: user.username,
        displayName: user.displayName,
        avatarUrl: resolveAvatarUrl(this.deps.mediaService, user.avatarUrl),
        membership: await this.deps.membershipService.getMembership(user.id),
      },
    }
  }

  private async login(profile: ExternalProfile, device?: UserSessionDevice) {
    const bound = await resolveExternalAccount(
      this.deps.db,
      profile,
      undefined,
      this.deps.authService.provision,
    ).catch((e) => {
      if (e instanceof AccountConflict) throw apiError('ACCOUNT_LINK_REQUIRED', 409)
      throw e
    })
    const user = await this.deps.userDao.findById(bound.id)
    if (!user || user.isBot) throw apiError('ACCOUNT_NOT_FOUND', 404)
    return { user, ...(await this.deps.accountCredentials.createSessionTokens(user, device)) }
  }

  async listLinkedAccounts(userId: string) {
    const accounts = await this.deps.oauthAccountDao.findByUserId(userId)
    return accounts.map(({ id, provider, providerEmail, createdAt }) => ({
      id,
      provider,
      providerEmail,
      createdAt,
    }))
  }

  async unlinkAccount(userId: string, accountId: string) {
    if (!z.string().uuid().safeParse(accountId).success) throw apiError('INVALID_RESOURCE_ID')
    if (!(await this.deps.oauthAccountDao.unlink(userId, accountId)))
      throw apiError('LINKED_ACCOUNT_NOT_FOUND', 404)
  }
}
