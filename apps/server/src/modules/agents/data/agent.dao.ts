import { apiError } from '../../../lib/api-error'
import { and, isNull, count, desc, eq, inArray, sql } from 'drizzle-orm'
import type { Database, DatabaseExecutor, DatabaseTransaction } from '../../../db'
import { alias } from 'drizzle-orm/pg-core'
import { agentCredentials, agents, users, agentListings, rentalContracts } from '../../../db/schema'

export class AgentDao {
  constructor(private deps: { db: Database }) {}

  private get db() {
    return this.deps.db
  }

  async findById(id: string, db: DatabaseExecutor = this.db) {
    const result = await db.select().from(agents).where(eq(agents.id, id)).limit(1)
    return result[0] ?? null
  }

  async lockById(id: string, tx: DatabaseTransaction) {
    const [row] = await tx.select().from(agents).where(eq(agents.id, id)).for('no key update')
    return row
  }

  async edit<T>(
    id: string,
    work: (tx: DatabaseTransaction, row: typeof agents.$inferSelect) => Promise<T>,
    credentialOwner?: string,
  ) {
    return this.db.transaction(async (tx) => {
      if (credentialOwner) {
        const [active] = await tx
          .select({ id: users.id })
          .from(users)
          .where(
            and(eq(users.id, credentialOwner), isNull(users.suspendedAt), eq(users.isBot, false)),
          )
          .for('share')
        if (!active) throw apiError('USER_SESSION_REQUIRED', 403)
      }
      const row = await this.lockById(id, tx)
      if (!row) throw apiError('BOT_NOT_FOUND', 404)
      return work(tx, row)
    })
  }

  // Signing serializes on the same Bot. Keep a leased or disputed
  // resource available until its contract has been closed.
  async assertNotRented(id: string, tx: DatabaseTransaction) {
    const [busy] = await tx
      .select({ id: rentalContracts.id })
      .from(rentalContracts)
      .innerJoin(agentListings, eq(agentListings.id, rentalContracts.listingId))
      .where(
        and(
          eq(agentListings.botId, id),
          inArray(rentalContracts.status, ['active', 'violated', 'disputed']),
        ),
      )
      .limit(1)
    if (busy) throw apiError('BOT_IS_RENTED', 409)
  }

  async findByIds(ids: string[]) {
    const uniqueIds = [...new Set(ids)]
    if (uniqueIds.length === 0) return []
    return this.db.select().from(agents).where(inArray(agents.id, uniqueIds))
  }

  async findByOwnerId(ownerId: string) {
    return this.db.select().from(agents).where(eq(agents.ownerId, ownerId))
  }

  async countByOwnerId(ownerId: string) {
    const result = await this.db
      .select({ value: count() })
      .from(agents)
      .where(eq(agents.ownerId, ownerId))
    return result[0]?.value ?? 0
  }

  async findAll(limit = 50, offset = 0) {
    return this.db
      .select()
      .from(agents)
      .orderBy(desc(agents.updatedAt), desc(agents.id))
      .limit(limit)
      .offset(offset)
  }

  provision<T>(work: (tx: DatabaseTransaction) => Promise<T>) {
    return this.db.transaction(work)
  }

  async create(
    data: {
      userId: string
      kernelType: string
      config: Record<string, unknown>
      ownerId: string
      status?: 'running' | 'stopped'
      oauthAppId?: string
    },
    db: DatabaseExecutor = this.db,
  ) {
    const result = await db.insert(agents).values(data).returning()
    return result[0]
  }

  async updateStatus(
    id: string,
    status: 'running' | 'stopped' | 'error',
    db: DatabaseExecutor = this.db,
  ) {
    const result = await db
      .update(agents)
      .set({
        status,
        ...(status === 'stopped' ? { lastHeartbeat: null } : {}),
        updatedAt: new Date(),
      })
      .where(eq(agents.id, id))
      .returning()
    return result[0] ?? null
  }

  async updateHeartbeat(id: string, db: DatabaseExecutor = this.db) {
    const result = await db
      .update(agents)
      .set({
        lastHeartbeat: sql`statement_timestamp()`,
        status: 'running',
        updatedAt: sql`statement_timestamp()`,
        totalOnlineSeconds: sql`${agents.totalOnlineSeconds} + CASE
          WHEN ${agents.lastHeartbeat} IS NOT NULL
            AND EXTRACT(EPOCH FROM (statement_timestamp() - ${agents.lastHeartbeat})) BETWEEN 0 AND 120
          THEN FLOOR(EXTRACT(EPOCH FROM (statement_timestamp() - ${agents.lastHeartbeat})))::int
          ELSE 0 END`,
      })
      .where(and(eq(agents.id, id), sql`${agents.status} <> 'stopped'`))
      .returning()
    return result[0] ?? null
  }

  async updateConfig(id: string, config: Record<string, unknown>, tx: DatabaseTransaction) {
    const result = await tx
      .update(agents)
      .set({ config, updatedAt: new Date() })
      .where(eq(agents.id, id))
      .returning()
    return result[0] ?? null
  }

  async findByUserId(userId: string, db: DatabaseExecutor = this.db) {
    const result = await db.select().from(agents).where(eq(agents.userId, userId)).limit(1)
    return result[0] ?? null
  }

  async findByUserIds(userIds: string[]) {
    if (userIds.length === 0) return []
    return this.db.select().from(agents).where(inArray(agents.userId, userIds))
  }

  async findPlayCatalogBotByTemplateSlug(templateSlug: string) {
    const result = await this.db
      .select({ agent: agents, user: users })
      .from(agents)
      .innerJoin(users, eq(agents.userId, users.id))
      .where(sql`${agents.config}->>'playTemplateSlug' = ${templateSlug} AND ${users.isBot} = true`)
      .limit(1)
    return result[0] ?? null
  }

  async credentialStatus(agentId: string, ownerId: string) {
    const c = agentCredentials
    const [state] = await this.db
      .select({
        active: sql<boolean>`coalesce(${c.expiresAt}>clock_timestamp(),false)`,
        issuedAt: c.issuedAt,
        expiresAt: c.expiresAt,
      })
      .from(agents)
      .leftJoin(
        c,
        and(eq(c.agentId, agents.id), eq(c.userId, agents.userId), eq(c.ownerId, agents.ownerId)),
      )
      .where(and(eq(agents.id, agentId), eq(agents.ownerId, ownerId)))
    if (!state) throw apiError('BOT_NOT_FOUND', 404)
    return state
  }
  async revokeCredential(tx: DatabaseTransaction, agentId: string) {
    await tx.delete(agentCredentials).where(eq(agentCredentials.agentId, agentId))
  }

  async rotateCredential(tx: DatabaseTransaction, record: typeof agentCredentials.$inferInsert) {
    await tx
      .insert(agentCredentials)
      .values(record)
      .onConflictDoUpdate({
        target: agentCredentials.agentId,
        set: { ...record, issuedAt: sql`clock_timestamp()` },
      })
  }

  async credentialActive(agentId: string, ownerId: string, userId: string, digest: string) {
    const owner = alias(users, 'owner')
    const c = agentCredentials
    const [match] = await this.db
      .select({ id: agents.id })
      .from(agents)
      .innerJoin(
        c,
        and(eq(c.agentId, agents.id), eq(c.userId, agents.userId), eq(c.ownerId, agents.ownerId)),
      )
      .innerJoin(users, eq(users.id, agents.userId))
      .innerJoin(owner, eq(owner.id, agents.ownerId))
      .where(
        and(
          eq(agents.id, agentId),
          eq(c.userId, userId),
          eq(c.ownerId, ownerId),
          eq(c.digest, digest),
          sql`${agents.status}<>'stopped'`,
          sql`${c.expiresAt}>clock_timestamp()`,
          eq(users.isBot, true),
          isNull(users.suspendedAt),
          eq(owner.isBot, false),
          isNull(owner.suspendedAt),
        ),
      )
    return !!match
  }

  /** Scoped delete by userId (owner) and agent id */
  async deleteByUserIdAndId(userId: string, id: string, tx: DatabaseTransaction) {
    await tx.delete(agents).where(and(eq(agents.id, id), eq(agents.ownerId, userId)))
  }

  /** Allocate one bot identity. A name collision must not abort the enclosing transaction. */
  async createBotUser(
    data: {
      username: string
      displayName: string
      avatarUrl?: string
    },
    db: DatabaseExecutor = this.db,
  ) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const username =
        attempt === 0
          ? data.username
          : `${data.username.slice(0, 27)}_${crypto.randomUUID().slice(0, 4)}`
      const [bot] = await db
        .insert(users)
        .values({
          email: `${username}@shadowob.bot`,
          username,
          displayName: data.displayName,
          avatarUrl: data.avatarUrl,
          isBot: true,
          passwordHash: 'bot-no-password',
        })
        .onConflictDoNothing()
        .returning()
      if (bot) return bot
    }
    throw apiError('BOT_USERNAME_IN_USE', 409)
  }
}
