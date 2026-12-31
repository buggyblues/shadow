import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { hash } from 'bcryptjs'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { ProvisionUser } from '../../identity/data/user.dao'
import type { Database } from '../../../db'
import { oauthAccounts, users, userSessions } from '../../../db/schema'

export const providerName = z.enum(['google', 'github'])
export type Provider = z.infer<typeof providerName>
type KeyPair = { clientId: string; clientSecret: string }
export type ProviderKeys = Partial<Record<Provider, KeyPair>>
export function configuredProviders(env: NodeJS.ProcessEnv = process.env) {
  const config: ProviderKeys = {}
  for (const provider of providerName.options) {
    const id = env[provider.toUpperCase() + '_CLIENT_ID']?.trim()
    const secret = env[provider.toUpperCase() + '_CLIENT_SECRET']?.trim()
    if (!!id !== !!secret) throw Error('Incomplete OAuth client configuration for ' + provider)
    if (id && secret) config[provider] = { clientId: id, clientSecret: secret }
  }
  return config
}

const endpoints = {
  google: {
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    profile: 'https://openidconnect.googleapis.com/v1/userinfo',
    scope: 'openid email profile',
  },
  github: {
    authorize: 'https://github.com/login/oauth/authorize',
    token: 'https://github.com/login/oauth/access_token',
    profile: 'https://api.github.com/user',
    scope: 'user:email',
  },
} as const

export const opaque = () => randomBytes(32).toString('base64url')
export const digest = (s: string) => createHash('sha256').update(s).digest('base64url')
type Challenge = { provider: Provider; verifier: string; state: string }
export type ExternalProfile = { provider: Provider; subject: string; email: string; name: string }
const email = z
  .string()
  .email()
  .max(255)
  .transform((value) => value.toLowerCase())
const subject = z.string().min(1).max(255)
const googleProfile = z.object({
  sub: subject,
  email,
  email_verified: z.literal(true),
  name: z.string().optional(),
})
const githubProfile = z.object({
  id: z.number().int().positive().safe(),
  login: z.string(),
  name: z.string().nullable().optional(),
})
const githubEmails = z.array(
  z.object({ email: z.string(), verified: z.boolean(), primary: z.boolean() }),
)
const providerToken = z.object({ access_token: z.string().min(1).max(8192) })

export class OAuthClients {
  constructor(
    readonly origin: string,
    readonly keys: ProviderKeys,
    private request: typeof fetch = fetch,
    private callbackKind: 'platform' | 'web' = 'platform',
  ) {}
  private callback(provider: Provider) {
    if (this.callbackKind === 'web')
      return this.origin + '/api/auth/oauth/' + provider + '/callback'
    return this.origin + '/api/auth/callback/' + provider
  }
  authorize({ provider, state, verifier }: Challenge) {
    const pair = this.keys[provider]
    if (!pair) throw Error('Provider unavailable')
    const endpoint = endpoints[provider]
    const u = new URL(endpoint.authorize)
    u.search = new URLSearchParams({
      client_id: pair.clientId,
      redirect_uri: this.callback(provider),
      response_type: 'code',
      scope: endpoint.scope,
      state,
      code_challenge_method: 'S256',
      code_challenge: digest(verifier),
    }).toString()
    return u.href
  }
  private async json(url: string, init: RequestInit) {
    const response = await this.request(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
    })
    if (!response.ok) throw Error('Provider unavailable')
    return response.json()
  }
  async exchange({ provider, verifier }: Challenge, code: string): Promise<ExternalProfile> {
    const pair = this.keys[provider]
    if (!pair) throw Error('Provider unavailable')
    const endpoint = endpoints[provider]
    const headers = { 'User-Agent': 'Ninoid', Accept: 'application/json' }
    const grant = providerToken.parse(
      await this.json(endpoint.token, {
        method: 'POST',
        headers,
        body: new URLSearchParams({
          client_id: pair.clientId,
          client_secret: pair.clientSecret,
          code,
          redirect_uri: this.callback(provider),
          code_verifier: verifier,
          grant_type: 'authorization_code',
        }),
      }),
    )
    // Access tokens are used only for the profile requests below. Never send
    // tokens to the client or store them as credentials for other services.
    const auth = { headers: { ...headers, Authorization: 'Bearer ' + grant.access_token } }
    const profile = await this.json(endpoint.profile, auth)
    if (provider === 'google') {
      const user = googleProfile.parse(profile)
      return {
        provider,
        subject: user.sub,
        email: user.email,
        name: user.name || user.email.split('@')[0]!,
      }
    }
    const user = githubProfile.parse(profile)
    const addresses = githubEmails.parse(
      await this.json('https://api.github.com/user/emails', auth),
    )
    const primary = addresses.find((x) => x.primary && x.verified)
    return {
      provider,
      subject: String(user.id),
      email: email.parse(primary?.email),
      name: user.name || user.login,
    }
  }
}

export class AccountConflict extends Error {}
// A verified email is contact information. It cannot authorize a link to an
// existing account. Linking requires the very same authenticated device at
// intent creation and redemption. Lock the device again at the binding write
// so a concurrently revoked login cannot finish linking an identity.
export async function resolveExternalAccount(
  db: Database,
  profile: ExternalProfile,
  device?: { userId: string; sessionId: string },
  provision?: ProvisionUser,
) {
  const { provider, subject: providerAccountId } = profile
  const providerEmail = email.parse(profile.email)
  const linkTo = device?.userId
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${provider + ':' + providerAccountId}, 1))`,
    )
    const [binding] = await tx
      .select({ userId: oauthAccounts.userId })
      .from(oauthAccounts)
      .where(
        and(
          eq(oauthAccounts.provider, provider),
          eq(oauthAccounts.providerAccountId, providerAccountId),
        ),
      )
    const id = binding?.userId ?? linkTo
    if (binding && linkTo && binding.userId !== linkTo) throw new AccountConflict()
    if (id) {
      const [user] = await tx
        .select({ id: users.id, username: users.username, email: users.email })
        .from(users)
        .where(and(eq(users.id, id), eq(users.isBot, false), isNull(users.suspendedAt)))
        .for('update')
      if (!user) throw new AccountConflict()
      if (device) {
        const [active] = await tx
          .select({ id: userSessions.id })
          .from(userSessions)
          .where(
            and(
              eq(userSessions.id, device.sessionId),
              eq(userSessions.userId, device.userId),
              isNull(userSessions.revokedAt),
            ),
          )
          .for('share')
        if (!active) throw new AccountConflict()
      }
      if (!binding) {
        const [other] = await tx
          .select({ id: oauthAccounts.id })
          .from(oauthAccounts)
          .where(and(eq(oauthAccounts.userId, id), eq(oauthAccounts.provider, provider)))
        if (other) throw new AccountConflict()
        await tx
          .insert(oauthAccounts)
          .values({ userId: user.id, provider, providerAccountId, providerEmail })
      }
      return { ...user, isNew: false }
    }
    const [existing] = await tx
      .select({ id: users.id })
      .from(users)
      .where(sql`NOT ${users.isBot} AND lower(btrim(${users.email})) = ${providerEmail}`)
    if (existing) throw new AccountConflict()
    const [created] = await tx
      .insert(users)
      .values({
        email: providerEmail,
        username: 'user_' + randomBytes(10).toString('hex'),
        displayName: profile.name.trim().slice(0, 64) || 'Ninoid',
        passwordHash: await hash(randomUUID(), 12),
      })
      .onConflictDoNothing()
      .returning()
    if (!created) throw new AccountConflict()
    await tx
      .insert(oauthAccounts)
      .values({ userId: created.id, provider, providerAccountId, providerEmail })
    await provision?.(created, tx)
    return { id: created.id, username: created.username, email: created.email, isNew: true }
  })
}
