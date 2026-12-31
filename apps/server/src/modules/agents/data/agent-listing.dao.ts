import { and, desc, eq, getTableColumns, gte, ilike, inArray, lte, or, sql } from 'drizzle-orm'
import type { Database, DatabaseExecutor, DatabaseTransaction } from '../../../db'
import { agentListings, rentalContracts, users } from '../../../db/schema'
import { agents } from '../../../db/schema/agents'
import { apiError } from '../../../lib/api-error'

type ListingFilter = {
  listingId?: string
  excludeOwner?: string
  keyword?: string
  deviceTier?: string
  osType?: string
  tags?: string[]
  minPrice?: number
  maxPrice?: number
}
const basePrice = agentListings.baseDailyRate
// Drizzle drops column qualifiers in single-table SELECT projections.
// The ID must explicitly reference the outer listing, never the contract.
const unsettled = sql<boolean>`exists(select 1 from ${rentalContracts}
 where ${rentalContracts.listingId}=${agentListings}.id
 and ${rentalContracts.status} in ('active','disputed','violated'))`
const withOccupancy = { ...getTableColumns(agentListings), isRented: unsettled }

export class AgentListingDao {
  constructor(private deps: { db: Database }) {}
  private get db() {
    return this.deps.db
  }

  async findById(id: string, db: DatabaseExecutor = this.db) {
    const r = await db.select().from(agentListings).where(eq(agentListings.id, id)).limit(1)
    return r[0] ?? null
  }

  async lockById(id: string, db: DatabaseTransaction) {
    const r = await db
      .select()
      .from(agentListings)
      .where(eq(agentListings.id, id))
      .limit(1)
      .for('update')
    return r[0] ?? null
  }

  async findByOwnerId(ownerId: string, opts?: { limit?: number; offset?: number }) {
    return this.db
      .select(withOccupancy)
      .from(agentListings)
      .where(eq(agentListings.ownerId, ownerId))
      .orderBy(desc(agentListings.createdAt), desc(agentListings.id))
      .limit(opts?.limit ?? 50)
      .offset(opts?.offset ?? 0)
  }

  async findByAgentId(botId: string) {
    return this.db
      .select()
      .from(agentListings)
      .where(eq(agentListings.botId, botId))
      .orderBy(desc(agentListings.createdAt))
  }

  available(opts?: ListingFilter) {
    const now = new Date()
    const conditions = [
      eq(agentListings.listingStatus, 'active'),
      or(lte(agentListings.availableFrom, now), sql`${agentListings.availableFrom} IS NULL`),
      or(gte(agentListings.availableUntil, now), sql`${agentListings.availableUntil} IS NULL`),
      sql`EXISTS (
        SELECT 1 FROM ${agents}
        WHERE ${agents.id} = ${agentListings.botId}
          AND ${agents.ownerId} = ${agentListings.ownerId}
          AND ${agents.config}->>'botMode' = 'shareable'
      )`,
      sql`EXISTS (SELECT 1 FROM ${users}
        WHERE ${users.id}=${agentListings.ownerId} AND ${users.economyStatus}='normal' AND ${users.suspendedAt} IS NULL AND NOT ${users.isBot})`,
      sql`not ${unsettled}`,
    ]
    if (opts?.excludeOwner) conditions.push(sql`${agentListings.ownerId}<>${opts.excludeOwner}`)
    if (opts?.listingId) conditions.push(eq(agentListings.id, opts.listingId))

    if (opts?.minPrice !== undefined) conditions.push(sql`${basePrice}>=${opts.minPrice}`)
    if (opts?.maxPrice !== undefined) conditions.push(sql`${basePrice}<=${opts.maxPrice}`)
    if (opts?.tags?.length)
      conditions.push(sql`${agentListings.tags} @> ${JSON.stringify(opts.tags)}::jsonb`)
    if (opts?.keyword) {
      conditions.push(
        or(
          ilike(agentListings.title, `%${opts.keyword}%`),
          ilike(agentListings.description, `%${opts.keyword}%`),
        )!,
      )
    }

    if (opts?.deviceTier) {
      const tiers = opts.deviceTier
        .split(',')
        .filter(Boolean) as (typeof agentListings.deviceTier.enumValues)[number][]
      if (tiers.length === 1) {
        conditions.push(eq(agentListings.deviceTier, tiers[0]!))
      } else if (tiers.length > 1) {
        conditions.push(inArray(agentListings.deviceTier, tiers))
      }
    }

    if (opts?.osType) {
      const types = opts.osType
        .split(',')
        .filter(Boolean) as (typeof agentListings.osType.enumValues)[number][]
      if (types.length === 1) {
        conditions.push(eq(agentListings.osType, types[0]!))
      } else if (types.length > 1) {
        conditions.push(inArray(agentListings.osType, types))
      }
    }

    return and(...conditions)
  }

  async availableById(id: string) {
    const [row] = await this.db
      .select()
      .from(agentListings)
      .where(this.available({ listingId: id }))
      .limit(1)
    return row
  }

  /** Browse active listings on marketplace with search, sort, and filter */
  async browse(
    opts?: ListingFilter & {
      sortBy?: 'popular' | 'newest' | 'price-asc' | 'price-desc'
      limit?: number
      offset?: number
    },
  ) {
    const getOrderBy = () => {
      switch (opts?.sortBy) {
        case 'newest':
          return desc(agentListings.createdAt)
        case 'price-asc':
          return basePrice
        case 'price-desc':
          return desc(basePrice)
        default:
          // Popular = weighted by rentalCount + viewCount
          return desc(sql`${agentListings.rentalCount} * 10 + ${agentListings.viewCount}`)
      }
    }
    const orderBy = getOrderBy()

    return this.db
      .select()
      .from(agentListings)
      .where(this.available(opts))
      .orderBy(orderBy, desc(agentListings.id))
      .limit(opts?.limit ?? 20)
      .offset(opts?.offset ?? 0)
  }

  async create(data: typeof agentListings.$inferInsert, db: DatabaseExecutor = this.db) {
    const [row] = await db.insert(agentListings).values(data).returning()
    if (!row) throw new Error('Listing could not be created')
    return row
  }

  async update(
    id: string,
    data: Partial<
      Omit<
        typeof agentListings.$inferInsert,
        'id' | 'ownerId' | 'createdAt' | 'rentalCount' | 'viewCount'
      >
    >,
    db: DatabaseExecutor = this.db,
  ) {
    const r = await db
      .update(agentListings)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(agentListings.id, id))
      .returning()
    return r[0] ?? null
  }

  async incrementRentalCount(id: string, db: DatabaseExecutor = this.db) {
    await db
      .update(agentListings)
      .set({ rentalCount: sql`${agentListings.rentalCount} + 1` })
      .where(eq(agentListings.id, id))
  }

  async removeOrArchive(userId: string, id: string) {
    return this.db.transaction(async (tx) => {
      const listing = await this.lockById(id, tx)
      if (!listing) throw apiError('RENTAL_LISTING_NOT_FOUND', 404)
      if (listing.ownerId !== userId) throw apiError('FORBIDDEN', 403)
      const [usage] = await tx
        .select({
          active: sql<boolean>`coalesce(bool_or(${rentalContracts.status} IN ('active','disputed','violated')),false)`,
          history: sql<boolean>`count(*)>0`,
        })
        .from(rentalContracts)
        .where(eq(rentalContracts.listingId, id))
      if (!usage || usage.active) throw apiError('RENTAL_LISTING_BUSY', 400)
      // A hard delete cascades to usage, contracts and violations.
      if (usage.history) await this.update(id, { listingStatus: 'closed' }, tx)
      else
        await tx
          .delete(agentListings)
          .where(and(eq(agentListings.id, id), eq(agentListings.ownerId, userId)))
    })
  }

  /** Find all listings (any status) that reference any of the given agent IDs */
  async findByAgentIds(botIds: string[]) {
    if (botIds.length === 0) return []
    return this.db
      .select({
        id: agentListings.id,
        botId: agentListings.botId,
        listingStatus: agentListings.listingStatus,
        isRented: unsettled,
      })
      .from(agentListings)
      .where(inArray(agentListings.botId, botIds))
      .orderBy(desc(agentListings.createdAt), desc(agentListings.id))
  }
}
