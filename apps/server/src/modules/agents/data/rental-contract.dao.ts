import { and, desc, eq, inArray, isNotNull, or, sql } from 'drizzle-orm'
import type { Database, DatabaseExecutor, DatabaseTransaction } from '../../../db'
import {
  agentListings,
  rentalContracts,
  rentalUsageRecords,
  rentalViolations,
  users,
} from '../../../db/schema'
import { agents } from '../../../db/schema/agents'

/* ──────────────── Rental Contract DAO ──────────────── */

import { effectiveContract } from '../rental-access'

export class RentalContractDao {
  constructor(private deps: { db: Database }) {}
  private get db() {
    return this.deps.db
  }

  async findById(id: string, db: DatabaseExecutor = this.db) {
    const r = await db.select().from(rentalContracts).where(eq(rentalContracts.id, id)).limit(1)
    return r[0] ?? null
  }

  async lockById(id: string, db: DatabaseTransaction) {
    const r = await db
      .select()
      .from(rentalContracts)
      .where(eq(rentalContracts.id, id))
      .limit(1)
      .for('update')
    return r[0] ?? null
  }

  async findByContractNo(contractNo: string) {
    const r = await this.db
      .select()
      .from(rentalContracts)
      .where(eq(rentalContracts.contractNo, contractNo))
      .limit(1)
    return r[0] ?? null
  }

  /** Get contracts where user is tenant (renting from others) */
  async findByTenantId(
    tenantId: string,
    opts?: { status?: string; limit?: number; offset?: number },
  ) {
    const conditions = [eq(rentalContracts.tenantId, tenantId)]
    if (opts?.status) {
      conditions.push(
        eq(
          rentalContracts.status,
          opts.status as (typeof rentalContracts.status.enumValues)[number],
        ),
      )
    }
    return this.db
      .select()
      .from(rentalContracts)
      .where(and(...conditions))
      .orderBy(desc(rentalContracts.createdAt), desc(rentalContracts.id))
      .limit(opts?.limit ?? 50)
      .offset(opts?.offset ?? 0)
  }

  /** Get contracts where user is owner (renting out to others) */
  async findByOwnerId(
    ownerId: string,
    opts?: { status?: string; limit?: number; offset?: number },
  ) {
    const conditions = [eq(rentalContracts.ownerId, ownerId)]
    if (opts?.status) {
      conditions.push(
        eq(
          rentalContracts.status,
          opts.status as (typeof rentalContracts.status.enumValues)[number],
        ),
      )
    }
    return this.db
      .select()
      .from(rentalContracts)
      .where(and(...conditions))
      .orderBy(desc(rentalContracts.createdAt), desc(rentalContracts.id))
      .limit(opts?.limit ?? 50)
      .offset(opts?.offset ?? 0)
  }

  /** Get all contracts for a user (both as owner and tenant) */
  async findByUserId(userId: string, opts?: { status?: string; limit?: number; offset?: number }) {
    const conditions = [
      or(eq(rentalContracts.tenantId, userId), eq(rentalContracts.ownerId, userId)),
    ]
    if (opts?.status) {
      conditions.push(
        eq(
          rentalContracts.status,
          opts.status as (typeof rentalContracts.status.enumValues)[number],
        ),
      )
    }
    return this.db
      .select()
      .from(rentalContracts)
      .where(and(...conditions))
      .orderBy(desc(rentalContracts.createdAt), desc(rentalContracts.id))
      .limit(opts?.limit ?? 50)
      .offset(opts?.offset ?? 0)
  }

  // Intentionally includes unsettled expirations to avoid leasing a listing
  // twice before final billing and cleanup have finished.
  async findActiveByListingId(listingId: string, db: DatabaseExecutor = this.db) {
    const r = await db
      .select()
      .from(rentalContracts)
      .where(
        and(
          eq(rentalContracts.listingId, listingId),
          inArray(rentalContracts.status, ['active', 'disputed', 'violated']),
        ),
      )
      .limit(1)
    return r[0] ?? null
  }

  /** Find active contracts that have passed their expiration time */
  async findExpiredActive() {
    return this.db
      .select()
      .from(rentalContracts)
      .where(
        and(
          eq(rentalContracts.status, 'active'),
          isNotNull(rentalContracts.expiresAt),
          sql`${rentalContracts.expiresAt}<=clock_timestamp()`,
        ),
      )
  }

  /** Find all active contracts (for scheduled billing). Excludes expired contracts. */
  async findAllActive() {
    return this.db.select().from(rentalContracts).where(effectiveContract())
  }

  /** Find contracts by listing IDs */
  async findByListingIds(listingIds: string[]) {
    if (listingIds.length === 0) return []
    return this.db
      .select()
      .from(rentalContracts)
      .where(inArray(rentalContracts.listingId, listingIds))
      .orderBy(desc(rentalContracts.createdAt), desc(rentalContracts.id))
  }

  async create(
    data: {
      contractNo: string
      listingId: string
      tenantId: string
      ownerId: string
      listingSnapshot?: Record<string, unknown>
      platformFeeRate?: number
      depositAmount?: number
      ownerTerms?: string
      platformTerms?: string
      tenantAgreedAt?: Date
      startsAt?: Date
      expiresAt?: Date | null
      /* Billing v2 */
      baseDailyRate?: number
      messageFee?: number
      lastBilledDailyAt?: Date
    },
    db: DatabaseExecutor = this.db,
  ) {
    const r = await db.insert(rentalContracts).values(data).returning()
    return r[0] ?? null
  }

  async update(
    id: string,
    data: Partial<{
      status: 'pending' | 'active' | 'completed' | 'cancelled' | 'violated' | 'disputed'
      tenantAgreedAt: Date
      terminatedAt: Date
      terminationReason: string
      totalCost: number
      /* Billing v2 */
      lastBilledDailyAt: Date
      lastBilledMessageCount: number
    }>,
    db: DatabaseExecutor = this.db,
  ) {
    const r = await db
      .update(rentalContracts)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(rentalContracts.id, id))
      .returning()
    return r[0] ?? null
  }

  /** Increment running total cost */
  async addCost(id: string, amount: number, db: DatabaseExecutor = this.db) {
    const r = await db
      .update(rentalContracts)
      .set({
        totalCost: sql`${rentalContracts.totalCost} + ${amount}`,
        updatedAt: new Date(),
      })
      .where(eq(rentalContracts.id, id))
      .returning()
    return r[0] ?? null
  }

  async incrementMessageCount(id: string, tx: DatabaseExecutor = this.db) {
    const [updated] = await tx
      .update(rentalContracts)
      .set({
        messageCount: sql`${rentalContracts.messageCount}+1`,
        updatedAt: new Date(),
      })
      .where(and(eq(rentalContracts.id, id), effectiveContract()))
      .returning()
    return updated ?? null
  }

  async messagePeer(userId: string, tx: DatabaseTransaction) {
    const [peer] = await tx
      .select({ isBot: users.isBot, id: agents.id, ownerId: agents.ownerId })
      .from(users)
      .leftJoin(agents, eq(agents.userId, users.id))
      .where(eq(users.id, userId))
      .limit(1)
    return peer
  }

  async lockTenantContract(
    tx: DatabaseTransaction,
    tenantId: string,
    botId: string,
    owner: string,
  ) {
    const [row] = await tx
      .select({ contract: rentalContracts })
      .from(rentalContracts)
      .innerJoin(agentListings, eq(rentalContracts.listingId, agentListings.id))
      .where(
        and(
          effectiveContract(),
          eq(rentalContracts.tenantId, tenantId),
          eq(rentalContracts.ownerId, owner),
          eq(agentListings.botId, botId),
        ),
      )
      .orderBy(desc(rentalContracts.createdAt), desc(rentalContracts.id))
      .limit(1)
      .for('update', { of: rentalContracts })
    return row?.contract
  }

  async findActiveByTenantAndAgentId(
    tenantId: string,
    botId: string,
    db: DatabaseExecutor = this.db,
  ) {
    const r = await db
      .select({ contract: rentalContracts })
      .from(rentalContracts)
      .innerJoin(agentListings, eq(rentalContracts.listingId, agentListings.id))
      .where(
        and(
          eq(rentalContracts.tenantId, tenantId),
          effectiveContract(),
          eq(agentListings.botId, botId),
        ),
      )
      .limit(1)
    return r[0]?.contract ?? null
  }

  async findActiveByAgentId(botId: string, db: DatabaseExecutor = this.db) {
    const rows = await db
      .select({ contract: rentalContracts })
      .from(rentalContracts)
      .innerJoin(agentListings, eq(rentalContracts.listingId, agentListings.id))
      .where(and(effectiveContract(), eq(agentListings.botId, botId)))
      .orderBy(desc(rentalContracts.createdAt), desc(rentalContracts.id))
    return rows.map((row) => row.contract)
  }

  async findActiveTenantBots(tenantId: string) {
    return this.db
      .select({ contract: rentalContracts, agent: agents })
      .from(rentalContracts)
      .innerJoin(agentListings, eq(rentalContracts.listingId, agentListings.id))
      .innerJoin(agents, eq(agentListings.botId, agents.id))
      .where(and(eq(rentalContracts.tenantId, tenantId), effectiveContract()))
      .orderBy(desc(rentalContracts.createdAt), desc(rentalContracts.id))
  }
}

/* ──────────────── Usage Record DAO ──────────────── */

export class RentalUsageDao {
  constructor(private deps: { db: Database }) {}
  private get db() {
    return this.deps.db
  }

  async findByContractId(contractId: string, opts?: { limit?: number; offset?: number }) {
    return this.db
      .select()
      .from(rentalUsageRecords)
      .where(eq(rentalUsageRecords.contractId, contractId))
      .orderBy(desc(rentalUsageRecords.createdAt), desc(rentalUsageRecords.id))
      .limit(opts?.limit ?? 50)
      .offset(opts?.offset ?? 0)
  }

  async create(
    data: {
      contractId: string
      usageEventId?: string
      billingStatus: 'platform' | 'pending' | 'included'
      startedAt: Date
      endedAt?: Date
      durationMinutes: number
      tokensConsumed?: number
      tokenCost?: number
      platformFee: number
      totalCost: number
      /* Billing v2 */
      usageMessageCount?: number
      messageCost?: number
      baseRentalCost?: number
    },
    db: DatabaseExecutor = this.db,
  ) {
    const r = await db.insert(rentalUsageRecords).values(data).returning()
    return r[0] ?? null
  }

  async findByUsageEventId(
    contractId: string,
    usageEventId: string,
    db: DatabaseExecutor = this.db,
  ) {
    const r = await db
      .select()
      .from(rentalUsageRecords)
      .where(
        and(
          eq(rentalUsageRecords.contractId, contractId),
          eq(rentalUsageRecords.usageEventId, usageEventId),
        ),
      )
      .limit(1)
    return r[0] ?? null
  }

  async getTotalByContractId(contractId: string) {
    const r = await this.db
      .select({ total: sql<number>`COALESCE(SUM(${rentalUsageRecords.totalCost}), 0)::int` })
      .from(rentalUsageRecords)
      .where(eq(rentalUsageRecords.contractId, contractId))
    return r[0]?.total ?? 0
  }
}

/* ──────────────── Violation DAO ──────────────── */

export class RentalViolationDao {
  constructor(private deps: { db: Database }) {}
  private get db() {
    return this.deps.db
  }

  async findByContractId(contractId: string, db: DatabaseExecutor = this.db) {
    return db
      .select()
      .from(rentalViolations)
      .where(eq(rentalViolations.contractId, contractId))
      .orderBy(desc(rentalViolations.createdAt))
  }

  async create(
    data: {
      contractId: string
      violatorId: string
      reporterId: string
      violationType: string
      description?: string
      penaltyAmount: number
    },
    db: DatabaseExecutor = this.db,
  ) {
    const r = await db.insert(rentalViolations).values(data).returning()
    return r[0] ?? null
  }
}
