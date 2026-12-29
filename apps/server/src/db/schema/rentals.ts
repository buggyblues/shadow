import { sql } from 'drizzle-orm'
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core'
import { agents } from './agents'
import { users } from './users'

/* ──────────────── Enums ──────────────── */

export const listingStatusEnum = pgEnum('listing_status', [
  'draft',
  'active',
  'paused',
  'expired',
  'closed',
])

export const rentalContractStatusEnum = pgEnum('rental_contract_status', [
  'pending',
  'active',
  'completed',
  'cancelled',
  'violated',
  'disputed',
])

export const deviceTierEnum = pgEnum('device_tier', ['high_end', 'mid_range', 'low_end'])

export const osTypeEnum = pgEnum('os_type', ['macos', 'windows', 'linux'])

/* ──────────────── Agent Listing ──────────────── */

/** Agent rental listing on the P2P marketplace. */
export const agentListings = pgTable(
  'agent_listings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Owner who rents out their Agent */
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Linked agent/bot instance */
    botId: uuid('agent_id').references(() => agents.id, { onDelete: 'set null' }),

    /* ── Listing Info ── */
    title: varchar('title', { length: 200 }).notNull(),
    description: text('description'),
    /** Skills / capabilities of this Agent */
    skills: jsonb('skills').$type<string[]>().default([]),
    /** Usage guidelines set by owner */
    guidelines: text('guidelines'),

    /* ── Device & Software ── */
    deviceTier: deviceTierEnum('device_tier').notNull().default('mid_range'),
    osType: osTypeEnum('os_type').notNull().default('macos'),
    /** Detailed device information */
    deviceInfo: jsonb('device_info')
      .$type<{
        model?: string
        cpu?: string
        ram?: string
        storage?: string
        gpu?: string
      }>()
      .default({}),
    /** Installed software tools available on the device */
    softwareTools: jsonb('software_tools').$type<string[]>().default([]),

    /* ── Pricing ── */
    /** Whether token costs are passed through to tenant */
    tokenFeePassthrough: boolean('token_fee_passthrough').default(true).notNull(),
    /** Deposit/penalty amount the renter must agree to (违约金) */
    depositAmount: integer('deposit_amount').default(0).notNull(),

    /** First day up front, subsequent full intervals only when the Bot is online. */
    baseDailyRate: integer('base_daily_rate').default(0).notNull(),
    /** Per-message fee in 虾币 (charged per tenant message) */
    messageFee: integer('message_fee').default(0).notNull(),

    /* ── Availability ── */
    listingStatus: listingStatusEnum('listing_status').default('draft').notNull(),
    /** Availability window start */
    availableFrom: timestamp('available_from', { withTimezone: true }),
    /** Availability window end (null = indefinite) */
    availableUntil: timestamp('available_until', { withTimezone: true }),

    /* ── Denormalized Counters ── */
    viewCount: integer('view_count').default(0).notNull(),
    rentalCount: integer('rental_count').default(0).notNull(),

    /* ── Search & Discovery ── */
    tags: jsonb('tags').$type<string[]>().default([]),

    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    prices: check(
      'agent_listing_prices',
      sql`${t.baseDailyRate}>=0 AND ${t.messageFee}>=0 AND ${t.depositAmount}>=0`,
    ),
    agentListingsOwnerIdIdx: index('agent_listings_owner_id_idx').on(t.ownerId),
  }),
)

/* ──────────────── Rental Contract ──────────────── */

/** Signed rental contract between two users for an Agent. */
export const rentalContracts = pgTable(
  'rental_contracts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Human-readable contract number */
    contractNo: varchar('contract_no', { length: 32 }).notNull().unique(),
    /** The listing this contract was created from */
    listingId: uuid('listing_id')
      .notNull()
      .references(() => agentListings.id, { onDelete: 'cascade' }),
    /** The tenant (renter / user of the Agent) */
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** The owner (landlord) of the Agent */
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),

    status: rentalContractStatusEnum('status').default('pending').notNull(),

    /** Frozen snapshot of the listing at time of contract signing */
    listingSnapshot: jsonb('listing_snapshot').$type<Record<string, unknown>>().default({}),

    /* ── Pricing Terms (frozen at sign time) ── */
    /** Platform fee rate in basis points (500 = 5%) */
    platformFeeRate: integer('platform_fee_rate').default(500).notNull(),
    /** Deposit / penalty for contract violations (虾币) */
    depositAmount: integer('deposit_amount').default(0).notNull(),

    /* ── Terms & Agreements ── */
    /** Owner's custom usage terms */
    ownerTerms: text('owner_terms'),
    /** Platform standard terms (snapshot) */
    platformTerms: text('platform_terms'),
    /** Timestamp when tenant agreed */
    tenantAgreedAt: timestamp('tenant_agreed_at', { withTimezone: true }),

    /* ── Duration ── */
    startsAt: timestamp('starts_at', { withTimezone: true }).defaultNow().notNull(),
    /** Contract end time (null = until manually terminated) */
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    /** Actual termination time */
    terminatedAt: timestamp('terminated_at', { withTimezone: true }),
    terminationReason: text('termination_reason'),

    /* ── Running Cost ── */
    totalCost: integer('total_cost').default(0).notNull(),

    /** Base daily fee frozen at sign time */
    baseDailyRate: integer('base_daily_rate').default(0).notNull(),
    /** Per-message fee frozen at sign time */
    messageFee: integer('message_fee').default(0).notNull(),
    /** Timestamp of last daily base fee billing */
    lastBilledDailyAt: timestamp('last_billed_daily_at', { withTimezone: true }),
    /** Running count of tenant messages sent */
    messageCount: integer('message_count').default(0).notNull(),
    /** Message count at last billing settlement */
    lastBilledMessageCount: integer('last_billed_message_count').default(0).notNull(),

    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    prices: check(
      'rental_contract_prices',
      sql`${t.baseDailyRate}>=0 AND ${t.messageFee}>=0 AND ${t.depositAmount}>=0`,
    ),
    rentalContractsListingIdIdx: index('rental_contracts_listing_id_idx').on(t.listingId),
    rentalContractsTenantIdIdx: index('rental_contracts_tenant_id_idx').on(t.tenantId),
    rentalContractsOwnerIdIdx: index('rental_contracts_owner_id_idx').on(t.ownerId),
    rentalContractsStatusIdx: index('rental_contracts_status_idx').on(t.status),
  }),
)

/* ──────────────── Usage Record ──────────────── */

/** Tracks individual usage sessions for billing. */
export const rentalUsageRecords = pgTable(
  'rental_usage_records',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    contractId: uuid('contract_id')
      .notNull()
      .references(() => rentalContracts.id, { onDelete: 'cascade' }),
    usageEventId: varchar('usage_event_id', { length: 120 }),
    // A report alone cannot authorize a charge. The writer must provide its source.
    billingStatus: text('billing_status')
      .$type<'platform' | 'included' | 'pending' | 'approved' | 'declined'>()
      .notNull(),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),

    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    /** Duration in minutes */
    durationMinutes: integer('duration_minutes').default(0).notNull(),

    /* ── Cost Breakdown ── */
    tokensConsumed: integer('tokens_consumed').default(0).notNull(),
    /** Token cost = tokens × token unit price */
    tokenCost: integer('token_cost').default(0).notNull(),
    /** Platform fee = subtotal × platformFeeRate */
    platformFee: integer('platform_fee').default(0).notNull(),
    /** Total = baseRentalCost + messageCost + tokenCost + platformFee */
    totalCost: integer('total_cost').default(0).notNull(),

    /** Number of messages billed in this record */
    usageMessageCount: integer('message_count').default(0).notNull(),
    /** Cost for messages in this billing period */
    messageCost: integer('message_cost').default(0).notNull(),
    /** Base daily rental cost in this billing period */
    baseRentalCost: integer('base_rental_cost').default(0).notNull(),

    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    rentalUsageRecordsContractIdIdx: index('rental_usage_records_contract_id_idx').on(t.contractId),
    rentalUsageRecordsUsageEventUnique: unique('rental_usage_records_usage_event_unique').on(
      t.contractId,
      t.usageEventId,
    ),
  }),
)

/* ──────────────── Violation ──────────────── */

/** Records of contract violations (e.g. owner self-use during rental). */
export const rentalViolations = pgTable(
  'rental_violations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    contractId: uuid('contract_id')
      .notNull()
      .references(() => rentalContracts.id, { onDelete: 'cascade' }),
    // Explicit reporting party for reviewed claims. Older reports are unowned.
    reporterId: uuid('reporter_id'),
    /** Party named in the report. A claim alone is not a finding. */
    violatorId: uuid('violator_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),

    /** Type of violation */
    violationType: varchar('violation_type', { length: 50 }).notNull(),
    description: text('description'),
    /** Penalty amount in 虾币 */
    penaltyAmount: integer('penalty_amount').default(0).notNull(),
    /** Whether the penalty has been paid */
    isPenaltyPaid: boolean('is_penalty_paid').default(false).notNull(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),

    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    rentalClaimQueue: index('rental_claim_queue')
      .on(t.createdAt, t.id)
      .where(sql`${t.resolvedAt} IS NULL`),
    rentalViolationsContractIdIdx: index('rental_violations_contract_id_idx').on(t.contractId),
    rentalViolationsViolatorIdIdx: index('rental_violations_violator_id_idx').on(t.violatorId),
    rentalViolationsContractTypeViolatorUnique: unique(
      'rental_violations_contract_type_violator_unique',
    ).on(t.contractId, t.violationType, t.violatorId),
  }),
)

export const rentalClaimReviews = pgTable(
  'rental_claim_reviews',
  {
    claimId: uuid('claim_id')
      .primaryKey()
      .references(() => rentalViolations.id, { onDelete: 'restrict' }),
    reviewerId: uuid('reviewer_id').notNull(),
    decision: varchar('decision', { length: 16 }).$type<'confirmed' | 'dismissed'>().notNull(),
    reason: varchar('reason', { length: 300 }).notNull(),
    paidAmount: integer('paid_amount').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    check('rental_claim_reviews_decision_check', sql`${t.decision} IN ('confirmed','dismissed')`),
    check('rental_claim_reviews_reason_check', sql`length(btrim(${t.reason}))>=3`),
    check(
      'rental_claim_reviews_paid_amount_check',
      sql`${t.paidAmount}>=0 AND (${t.paidAmount}=0 OR ${t.decision}='confirmed')`,
    ),
  ],
)
