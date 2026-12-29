import { apiError } from '../../../lib/api-error'
import { and, isNull, eq, gt, sql, getTableColumns } from 'drizzle-orm'
import type { DatabaseExecutor } from '../../../db'
import {
  oauthAccessTokens,
  oauthApps,
  oauthAuthorizationCodes,
  oauthConsents,
  oauthRefreshTokens,
} from '../../../db/schema'
import { users } from '../../../db/schema/users'

export class OAuthAppDao {
  constructor(private deps: { db: DatabaseExecutor }) {}

  private get db() {
    return this.deps.db
  }

  async create(data: {
    userId: string
    clientId: string
    clientSecretHash: string
    name: string
    description?: string
    homepageUrl?: string
    logoUrl?: string
    redirectUris: string[]
    publicClient?: boolean
  }) {
    const result = await this.db.insert(oauthApps).values(data).returning()
    return result[0]
  }

  async findById(id: string) {
    const result = await this.db.select().from(oauthApps).where(eq(oauthApps.id, id)).limit(1)
    return result[0] ?? null
  }

  async findByClientId(clientId: string) {
    const result = await this.db
      .select()
      .from(oauthApps)
      .where(eq(oauthApps.clientId, clientId))
      .limit(1)
    return result[0] ?? null
  }

  async findByUserId(userId: string) {
    return this.db.select().from(oauthApps).where(eq(oauthApps.userId, userId))
  }

  async update(
    id: string,
    data: Partial<{
      name: string
      description: string
      homepageUrl: string
      logoUrl: string
      redirectUris: string[]
      publicClient: boolean
      isActive: boolean
    }>,
  ) {
    return this.db.transaction(async (tx) => {
      const [before] = await tx.select().from(oauthApps).where(eq(oauthApps.id, id)).for('update')
      if (!before) return null
      const [updated] = await tx
        .update(oauthApps)
        .set({ ...data, updatedAt: new Date() })
        .where(eq(oauthApps.id, id))
        .returning()
      if (!updated) return null
      if (before.publicClient !== updated.publicClient || !updated.isActive) {
        await tx.delete(oauthAuthorizationCodes).where(eq(oauthAuthorizationCodes.appId, id))
        await tx.delete(oauthAccessTokens).where(eq(oauthAccessTokens.appId, id))
        await tx.delete(oauthConsents).where(eq(oauthConsents.appId, id))
      } else if (data.redirectUris) {
        await tx.delete(oauthAuthorizationCodes).where(eq(oauthAuthorizationCodes.appId, id))
      }
      return updated
    })
  }

  async updateSecret(id: string, clientSecretHash: string) {
    return this.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(oauthApps)
        .set({ clientSecretHash, updatedAt: new Date() })
        .where(eq(oauthApps.id, id))
        .returning()
      // A code or refresh credential bound to the previous secret must not
      // be carried into a new client configuration.
      await tx.delete(oauthAuthorizationCodes).where(eq(oauthAuthorizationCodes.appId, id))
      await tx.delete(oauthAccessTokens).where(eq(oauthAccessTokens.appId, id))
      return updated ?? null
    })
  }

  async delete(id: string) {
    await this.db.delete(oauthApps).where(eq(oauthApps.id, id))
  }

  async deleteByUserIdAndClientId(userId: string, clientId: string) {
    const result = await this.db
      .delete(oauthApps)
      .where(and(eq(oauthApps.userId, userId), eq(oauthApps.clientId, clientId)))
      .returning()
    return result[0] ?? null
  }

  // Approval, silent issuance, one-time exchanges and revocation use one
  // serialization point, including the window before a first consent exists.
  async withGrant<T>(
    appId: string,
    userId: string,
    run: (store: OAuthAppDao, client: typeof oauthApps.$inferSelect) => Promise<T>,
    verified?: Pick<typeof oauthApps.$inferSelect, 'publicClient' | 'clientSecretHash'>,
  ): Promise<T> {
    return this.db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${'oauth:' + appId + ':' + userId},0))`,
      )
      const [app] = await tx.select().from(oauthApps).where(eq(oauthApps.id, appId)).for('share')
      if (
        !app ||
        (verified &&
          (!app.isActive ||
            app.publicClient !== verified.publicClient ||
            app.clientSecretHash !== verified.clientSecretHash))
      )
        throw apiError('INVALID_OAUTH_CLIENT', 401)
      const [human] = await tx
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.id, userId), eq(users.isBot, false), isNull(users.suspendedAt)))
        .for('share')
      if (!human) throw apiError('USER_SESSION_REQUIRED', 403)
      return run(new OAuthAppDao({ db: tx }), app)
    })
  }

  // --- Authorization Codes ---

  async createAuthorizationCode(data: {
    code: string
    appId: string
    userId: string
    redirectUri: string
    scope: string
    codeChallenge?: string
    codeChallengeMethod?: string
    expiresAt: Date
  }) {
    const result = await this.db.insert(oauthAuthorizationCodes).values(data).returning()
    return result[0]
  }

  async findAuthorizationCode(code: string) {
    const result = await this.db
      .select()
      .from(oauthAuthorizationCodes)
      .where(eq(oauthAuthorizationCodes.code, code))
      .limit(1)
    return result[0] ?? null
  }

  async markAuthorizationCodeUsed(id: string) {
    const [used] = await this.db
      .update(oauthAuthorizationCodes)
      .set({ used: true })
      .where(
        and(
          eq(oauthAuthorizationCodes.id, id),
          eq(oauthAuthorizationCodes.used, false),
          gt(oauthAuthorizationCodes.expiresAt, sql`clock_timestamp()`),
        ),
      )
      .returning({ id: oauthAuthorizationCodes.id })
    if (!used) throw apiError('INVALID_AUTHORIZATION_CODE')
  }

  async clearAuthorizationCodes(appId: string, userId: string) {
    await this.db
      .delete(oauthAuthorizationCodes)
      .where(
        and(eq(oauthAuthorizationCodes.appId, appId), eq(oauthAuthorizationCodes.userId, userId)),
      )
  }

  // --- Access Tokens ---

  async createAccessToken(data: {
    tokenHash: string
    appId: string
    userId: string
    scope: string
    expiresAt: Date
  }) {
    const result = await this.db.insert(oauthAccessTokens).values(data).returning()
    return result[0]
  }

  async findAccessTokenByHash(tokenHash: string) {
    const result = await this.db
      .select(getTableColumns(oauthAccessTokens))
      .from(oauthAccessTokens)
      .innerJoin(oauthApps, eq(oauthApps.id, oauthAccessTokens.appId))
      .innerJoin(users, eq(users.id, oauthAccessTokens.userId))
      .innerJoin(
        oauthConsents,
        and(
          eq(oauthConsents.userId, oauthAccessTokens.userId),
          eq(oauthConsents.appId, oauthAccessTokens.appId),
        ),
      )
      .where(
        and(
          eq(oauthAccessTokens.tokenHash, tokenHash),
          eq(oauthApps.isActive, true),
          eq(users.isBot, false),
          isNull(users.suspendedAt),
          gt(oauthAccessTokens.expiresAt, sql`clock_timestamp()`),
          sql`string_to_array(${oauthAccessTokens.scope},' ') <@ string_to_array(${oauthConsents.scope},' ')`,
        ),
      )
      .limit(1)
    return result[0] ?? null
  }

  async deleteAccessTokensByAppAndUser(appId: string, userId: string) {
    await this.db
      .delete(oauthAccessTokens)
      .where(and(eq(oauthAccessTokens.appId, appId), eq(oauthAccessTokens.userId, userId)))
  }

  // --- Refresh Tokens ---

  async createRefreshToken(data: {
    tokenHash: string
    accessTokenId: string
    appId: string
    userId: string
    expiresAt: Date
  }) {
    const result = await this.db.insert(oauthRefreshTokens).values(data).returning()
    return result[0]
  }

  async findRefreshTokenByHash(tokenHash: string) {
    const result = await this.db
      .select({ ...getTableColumns(oauthRefreshTokens), scope: oauthAccessTokens.scope })
      .from(oauthRefreshTokens)
      .innerJoin(
        oauthAccessTokens,
        and(
          eq(oauthAccessTokens.id, oauthRefreshTokens.accessTokenId),
          eq(oauthAccessTokens.appId, oauthRefreshTokens.appId),
          eq(oauthAccessTokens.userId, oauthRefreshTokens.userId),
        ),
      )
      .where(eq(oauthRefreshTokens.tokenHash, tokenHash))
      .limit(1)
    return result[0] ?? null
  }

  async revokeRefreshToken(id: string) {
    const [row] = await this.db
      .update(oauthRefreshTokens)
      .set({ revoked: true })
      .where(
        and(
          eq(oauthRefreshTokens.id, id),
          eq(oauthRefreshTokens.revoked, false),
          gt(oauthRefreshTokens.expiresAt, sql`clock_timestamp()`),
        ),
      )
      .returning({ id: oauthRefreshTokens.id })
    if (!row) throw apiError('INVALID_REFRESH_TOKEN', 401)
  }

  // --- Consents ---

  async findConsent(userId: string, appId: string) {
    const result = await this.db
      .select()
      .from(oauthConsents)
      .where(and(eq(oauthConsents.userId, userId), eq(oauthConsents.appId, appId)))
      .limit(1)
    return result[0] ?? null
  }

  async upsertConsent(userId: string, appId: string, scope: string) {
    const [saved] = await this.db
      .insert(oauthConsents)
      .values({ userId, appId, scope })
      .onConflictDoUpdate({
        target: [oauthConsents.userId, oauthConsents.appId],
        set: { scope, updatedAt: sql`clock_timestamp()` },
      })
      .returning()
    return saved
  }

  async findConsentsByUserId(userId: string) {
    return this.db.select().from(oauthConsents).where(eq(oauthConsents.userId, userId))
  }

  async deleteConsent(userId: string, appId: string) {
    await this.db
      .delete(oauthConsents)
      .where(and(eq(oauthConsents.userId, userId), eq(oauthConsents.appId, appId)))
  }
}
