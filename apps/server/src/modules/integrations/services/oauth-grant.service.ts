import { createHash, randomBytes } from 'node:crypto'
import { compare } from 'bcryptjs'
import type { OAuthAppDao } from '../data/oauth.dao'
import type { UserDao } from '../../identity/data/user.dao'
import type { MediaService } from '../../storage/services/media.service'
import { resolveAvatarUrl } from '../../../lib/avatar-url'
import type { AuthorizeApproveInput } from '../validation/oauth.schema'
import { apiError } from '../../../lib/api-error'

function generateToken(prefix: string): string {
  return `${prefix}_${randomBytes(32).toString('hex')}`
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url')
}

function oauthBaseUrl() {
  return (process.env.OAUTH_BASE_URL ?? 'http://localhost:3000').replace(/\/+$/, '')
}

// OAuth userinfo crosses app origins. Keep avatar URLs absolute so apps can render
// the stable public identity image without an extra media authorization step.
export function absoluteOAuthUrl(value: string | null): string | null {
  if (!value || !value.startsWith('/')) return value
  return `${oauthBaseUrl()}${value}`
}

const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000 // 1 hour
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000 // 30 days
const AUTH_CODE_TTL_MS = 10 * 60 * 1000 // 10 minutes
const SHADOW_CLIPPER_CLIENT_ID = 'shadow-clipper'
const SHADOW_CLIPPER_REDIRECT = /^https:\/\/[a-p]{32}\.chromiumapp\.org\/shadow\/?$/

export const VALID_OAUTH_SCOPES = [
  'user:read',
  'user:email',
  'servers:read',
  'servers:write',
  'channels:read',
  'channels:write',
  'messages:read',
  'messages:write',
  'attachments:read',
  'attachments:write',
  'workspaces:read',
  'workspaces:write',
  'bots:create',
  'bots:manage',
  'commerce:read',
  'commerce:write',
] as const

function oauthScopeSet(scope: string) {
  return new Set(
    scope
      .split(' ')
      .map((item) => item.trim())
      .filter(Boolean),
  )
}

function oauthScopeCovers(granted: string, requested: string) {
  const grantedScopes = oauthScopeSet(granted)
  return Array.from(oauthScopeSet(requested)).every((scope) => grantedScopes.has(scope))
}

function oauthRedirectMatches(clientId: string, registeredUris: string[], redirectUri: string) {
  if (registeredUris.includes(redirectUri)) return true
  return clientId === SHADOW_CLIPPER_CLIENT_ID && SHADOW_CLIPPER_REDIRECT.test(redirectUri)
}

export class OAuthGrantService {
  constructor(
    private deps: { oauthAppDao: OAuthAppDao; userDao: UserDao; mediaService: MediaService },
  ) {}
  async validateAuthorizeRequest(
    clientId: string,
    redirectUri: string,
    scope: string,
    codeChallenge?: string,
    codeChallengeMethod?: 'S256',
  ) {
    const app = await this.deps.oauthAppDao.findByClientId(clientId)
    return this.validateApp(app, redirectUri, scope, codeChallenge, codeChallengeMethod)
  }
  private validateApp(
    app: Awaited<ReturnType<OAuthAppDao['findByClientId']>>,
    redirectUri: string,
    scope: string,
    codeChallenge?: string,
    codeChallengeMethod?: 'S256',
  ) {
    if (!app || !app.isActive) {
      throw Object.assign(new Error('Invalid client_id'), { status: 400 })
    }
    const uris = app.redirectUris as string[]
    if (!oauthRedirectMatches(app.clientId, uris, redirectUri)) {
      throw Object.assign(new Error('Invalid redirect_uri'), { status: 400 })
    }
    // validate scope
    const requestedScopes = [...oauthScopeSet(scope)]
    if (!requestedScopes.length || scope.length > 255) throw apiError('INVALID_SCOPE')
    for (const s of requestedScopes) {
      if (!(VALID_OAUTH_SCOPES as readonly string[]).includes(s)) {
        throw Object.assign(new Error(`Invalid scope: ${s}`), { status: 400 })
      }
    }
    if (app.publicClient && (!codeChallenge || codeChallengeMethod !== 'S256')) {
      throw Object.assign(new Error('Public clients require S256 PKCE'), { status: 400 })
    }
    if (!codeChallenge && codeChallengeMethod) {
      throw Object.assign(new Error('code_challenge is required'), { status: 400 })
    }
    if (
      codeChallenge &&
      (codeChallengeMethod !== 'S256' || !/^[a-zA-Z0-9_-]{43}$/.test(codeChallenge))
    )
      throw apiError('INVALID_PKCE_CHALLENGE')
    return {
      appId: app.id,
      appName: app.name,
      appLogoUrl: app.logoUrl,
      homepageUrl: app.homepageUrl,
      publicClient: app.publicClient,
      scope: requestedScopes.join(' '),
    }
  }

  private async clearGrant(store: OAuthAppDao, userId: string, appId: string) {
    await store.clearAuthorizationCodes(appId, userId)
    // The refresh token has an ON DELETE CASCADE reference to its access token.
    await store.deleteAccessTokensByAppAndUser(appId, userId)
  }

  private async authorize(userId: string, input: AuthorizeApproveInput, silent: boolean) {
    const { oauthAppDao } = this.deps
    const app = await oauthAppDao.findByClientId(input.clientId)
    if (!app || !app.isActive) throw Object.assign(new Error('Invalid client_id'), { status: 400 })
    return oauthAppDao.withGrant(
      app.id,
      userId,
      async (store, locked) => {
        const { scope, appId } = this.validateApp(
          locked,
          input.redirectUri,
          input.scope,
          input.codeChallenge,
          input.codeChallengeMethod,
        )
        if (appId !== app.id) throw apiError('INVALID_OAUTH_CLIENT', 401)
        const consent = await store.findConsent(userId, appId)
        if (silent) {
          if (!consent || !oauthScopeCovers(consent.scope, scope))
            throw Object.assign(new Error('OAuth consent required'), {
              status: 428,
              code: 'OAUTH_CONSENT_REQUIRED',
            })
        } else {
          // A later expansion cannot resurrect credentials invalidated by a narrower decision.
          if (!consent || !oauthScopeCovers(scope, consent.scope))
            await this.clearGrant(store, userId, appId)
          await store.upsertConsent(userId, appId, scope)
        }
        const code = randomBytes(32).toString('hex')
        await store.createAuthorizationCode({
          code: 'sha256:' + hashToken(code),
          appId,
          userId,
          redirectUri: input.redirectUri,
          scope,
          codeChallenge: input.codeChallenge,
          codeChallengeMethod: input.codeChallengeMethod,
          expiresAt: new Date(Date.now() + AUTH_CODE_TTL_MS),
        })
        return { code, state: input.state }
      },
      app,
    )
  }

  approveAuthorization(userId: string, input: AuthorizeApproveInput) {
    return this.authorize(userId, input, false)
  }

  approveAuthorizationFromExistingConsent(userId: string, input: AuthorizeApproveInput) {
    return this.authorize(userId, input, true)
  }

  private async client(clientId: string, clientSecret?: string) {
    const app = await this.deps.oauthAppDao.findByClientId(clientId)
    if (!app || !app.isActive) throw Object.assign(new Error('Invalid client'), { status: 401 })
    if (
      !app.publicClient &&
      (!clientSecret ||
        Buffer.byteLength(clientSecret) > 72 ||
        !(await compare(clientSecret, app.clientSecretHash)))
    )
      throw Object.assign(new Error('Invalid client credentials'), { status: 401 })
    return app
  }

  private async requireGrant(store: OAuthAppDao, userId: string, appId: string, scope: string) {
    const consent = await store.findConsent(userId, appId)
    if (!scope.trim() || !consent || !oauthScopeCovers(consent.scope, scope))
      throw apiError('OAUTH_CONSENT_REQUIRED', 401)
  }

  async exchangeAuthorizationCode(
    code: string,
    clientId: string,
    clientSecret: string | undefined,
    redirectUri: string,
    codeVerifier?: string,
  ) {
    const { oauthAppDao } = this.deps

    const app = await this.client(clientId, clientSecret)
    const authCode = await oauthAppDao.findAuthorizationCode('sha256:' + hashToken(code))
    if (!authCode) {
      throw Object.assign(new Error('Invalid authorization code'), { status: 400 })
    }
    if (authCode.appId !== app.id) {
      throw Object.assign(new Error('Code does not match client'), { status: 400 })
    }
    if (authCode.used) {
      throw Object.assign(new Error('Authorization code already used'), { status: 400 })
    }
    if (authCode.redirectUri !== redirectUri) {
      throw Object.assign(new Error('redirect_uri mismatch'), { status: 400 })
    }
    if (new Date() > authCode.expiresAt) {
      throw Object.assign(new Error('Authorization code expired'), { status: 400 })
    }
    if (app.publicClient || authCode.codeChallenge || authCode.codeChallengeMethod) {
      if (
        authCode.codeChallengeMethod !== 'S256' ||
        !authCode.codeChallenge ||
        !codeVerifier ||
        !/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier) ||
        pkceChallenge(codeVerifier) !== authCode.codeChallenge
      ) {
        throw Object.assign(new Error('Invalid PKCE code_verifier'), { status: 400 })
      }
    }

    return oauthAppDao.withGrant(
      app.id,
      authCode.userId,
      async (store) => {
        await this.requireGrant(store, authCode.userId, app.id, authCode.scope)
        await store.markAuthorizationCodeUsed(authCode.id)
        return this.issueTokens(store, app.id, authCode.userId, authCode.scope)
      },
      app,
    )
  }

  async refreshAccessToken(refreshTokenValue: string, clientId: string, clientSecret?: string) {
    const { oauthAppDao } = this.deps
    const app = await this.client(clientId, clientSecret)
    // Verify refresh token
    const tokenHash = hashToken(refreshTokenValue)
    const refreshToken = await oauthAppDao.findRefreshTokenByHash(tokenHash)
    if (!refreshToken || refreshToken.revoked) {
      throw Object.assign(new Error('Invalid refresh token'), { status: 401 })
    }
    if (refreshToken.appId !== app.id) {
      throw Object.assign(new Error('Token does not match client'), { status: 401 })
    }
    if (new Date() > refreshToken.expiresAt) {
      throw Object.assign(new Error('Refresh token expired'), { status: 401 })
    }

    return oauthAppDao.withGrant(
      app.id,
      refreshToken.userId,
      async (store) => {
        // Bind this rotation to the original access token. A later consent may be wider.
        await this.requireGrant(store, refreshToken.userId, app.id, refreshToken.scope)
        await store.revokeRefreshToken(refreshToken.id)
        return this.issueTokens(store, app.id, refreshToken.userId, refreshToken.scope)
      },
      app,
    )
  }

  private async issueTokens(
    oauthAppDao: OAuthAppDao,
    appId: string,
    userId: string,
    scope: string,
  ) {
    const accessTokenValue = generateToken('oat')
    const refreshTokenValue = generateToken('ort')

    const accessTokenHash = hashToken(accessTokenValue)
    const refreshTokenHash = hashToken(refreshTokenValue)

    const accessExpiresAt = new Date(Date.now() + ACCESS_TOKEN_TTL_MS)
    const refreshExpiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_MS)

    const accessToken = await oauthAppDao.createAccessToken({
      tokenHash: accessTokenHash,
      appId,
      userId,
      scope,
      expiresAt: accessExpiresAt,
    })

    await oauthAppDao.createRefreshToken({
      tokenHash: refreshTokenHash,
      accessTokenId: accessToken!.id,
      appId,
      userId,
      expiresAt: refreshExpiresAt,
    })

    return {
      access_token: accessTokenValue,
      token_type: 'Bearer',
      expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
      refresh_token: refreshTokenValue,
      scope,
    }
  }

  // ─── Resource Access ──────────────────────────────

  async getUserInfo(accessTokenValue: string) {
    const { oauthAppDao, userDao } = this.deps

    const tokenHash = hashToken(accessTokenValue)
    const token = await oauthAppDao.findAccessTokenByHash(tokenHash)
    if (!token) {
      throw Object.assign(new Error('Invalid access token'), { status: 401 })
    }
    if (new Date() > token.expiresAt) {
      throw Object.assign(new Error('Access token expired'), { status: 401 })
    }

    const user = await userDao.findById(token.userId)
    if (!user) {
      throw Object.assign(new Error('User not found'), { status: 404 })
    }

    const scopes = token.scope.split(' ')
    if (!scopes.includes('user:read')) throw apiError('INSUFFICIENT_SCOPE', 403)
    const result: Record<string, unknown> = {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      avatarUrl: absoluteOAuthUrl(resolveAvatarUrl(this.deps.mediaService, user.avatarUrl)),
    }
    if (scopes.includes('user:email')) {
      result.email = user.email
    }

    return result
  }

  // ─── Consent Management ───────────────────────────

  async listUserConsents(userId: string) {
    const { oauthAppDao } = this.deps
    const consents = await oauthAppDao.findConsentsByUserId(userId)
    const results = []
    for (const consent of consents) {
      const app = await oauthAppDao.findById(consent.appId)
      if (app) {
        results.push({
          appId: app.id,
          appName: app.name,
          appLogoUrl: app.logoUrl,
          scope: consent.scope,
          createdAt: consent.createdAt,
        })
      }
    }
    return results
  }

  async revokeConsent(userId: string, appId: string) {
    const { oauthAppDao } = this.deps

    await oauthAppDao.withGrant(appId, userId, async (store) => {
      await this.clearGrant(store, userId, appId)
      await store.deleteConsent(userId, appId)
    })
  }
}
