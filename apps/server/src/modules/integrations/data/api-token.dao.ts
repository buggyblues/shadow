import { apiError } from '../../../lib/api-error'
import { sql, and, eq, isNull, getTableColumns } from 'drizzle-orm'
import type { Database } from '../../../db'
import { apiTokens, users } from '../../../db/schema'

export class ApiTokenDao {
  constructor(private deps: { db: Database }) {}

  private get db() {
    return this.deps.db
  }

  async create(data: {
    userId: string
    tokenHash: string
    name: string
    scope: string
    expiresAt?: Date | null
  }) {
    return this.db.transaction(async (tx) => {
      const [owner] = await tx
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.id, data.userId), eq(users.isBot, false), isNull(users.suspendedAt)))
        .for('share')
      if (!owner) throw apiError('USER_SESSION_REQUIRED', 403)
      const result = await tx
        .insert(apiTokens)
        .values({
          userId: data.userId,
          tokenHash: data.tokenHash,
          name: data.name,
          scope: data.scope,
          expiresAt: data.expiresAt ?? null,
        })
        .returning()
      return result[0]
    })
  }

  async findByHash(tokenHash: string) {
    const result = await this.db
      .select(getTableColumns(apiTokens))
      .from(apiTokens)
      .innerJoin(users, eq(users.id, apiTokens.userId))
      .where(
        and(
          isNull(users.suspendedAt),
          eq(users.isBot, false),
          eq(apiTokens.tokenHash, tokenHash),
          eq(apiTokens.revoked, false),
        ),
      )
      .limit(1)
    return result[0] ?? null
  }

  async findByUserId(userId: string) {
    return this.db
      .select({
        id: apiTokens.id,
        name: apiTokens.name,
        scope: apiTokens.scope,
        lastUsedAt: apiTokens.lastUsedAt,
        expiresAt: apiTokens.expiresAt,
        revoked: apiTokens.revoked,
        createdAt: apiTokens.createdAt,
      })
      .from(apiTokens)
      .where(eq(apiTokens.userId, userId))
  }

  async findById(id: string, userId: string) {
    const result = await this.db
      .select()
      .from(apiTokens)
      .where(and(eq(apiTokens.id, id), eq(apiTokens.userId, userId)))
      .limit(1)
    return result[0] ?? null
  }

  async revoke(id: string, userId: string) {
    const result = await this.db
      .update(apiTokens)
      .set({ revoked: true })
      .where(and(eq(apiTokens.id, id), eq(apiTokens.userId, userId)))
      .returning()
    return result[0] ?? null
  }

  async deleteByUserIdAndId(userId: string, id: string) {
    const result = await this.db
      .delete(apiTokens)
      .where(and(eq(apiTokens.id, id), eq(apiTokens.userId, userId)))
      .returning()
    return result[0] ?? null
  }

  async updateLastUsed(id: string) {
    await this.db
      .update(apiTokens)
      .set({ lastUsedAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(apiTokens.id, id),
          eq(apiTokens.revoked, false),
          sql`(${apiTokens.lastUsedAt} is null or ${apiTokens.lastUsedAt} <= clock_timestamp()-interval '1 minute')`,
        ),
      )
  }
}
