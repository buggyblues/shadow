import { sql } from 'drizzle-orm'
import {
  boolean,
  index,
  integer,
  pgTable,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core'
import { users } from './users'

const time = (name: string) => timestamp(name, { withTimezone: true })
const memberId = () =>
  uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' })
const method = () => varchar('method', { length: 12 }).$type<'wallet' | 'points'>().notNull()

export const membershipPlans = pgTable('membership_plans', {
  id: uuid('id').primaryKey().defaultRandom(),
  code: varchar('code', { length: 64 }).notNull().unique(),
  name: varchar('name', { length: 100 }).notNull(),
  periodDays: integer('period_days').notNull(),
  priceCoins: integer('price_coins').notNull(),
  pricePoints: integer('price_points'),
  rewardPoints: integer('reward_points').notNull().default(0),
  available: boolean('available').notNull().default(true),
  createdAt: time('created_at').notNull().defaultNow(),
})

export const membershipSubscriptions = pgTable(
  'membership_subscriptions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: memberId(),
    planId: uuid('plan_id')
      .notNull()
      .references(() => membershipPlans.id),
    status: varchar('status', { length: 16 })
      .$type<'active' | 'expired' | 'refunded'>()
      .notNull()
      .default('active'),
    method: method(),
    amount: integer('amount').notNull(),
    autoRenew: boolean('auto_renew').notNull().default(false),
    reason: varchar('reason', { length: 64 }),
    startedAt: time('started_at').notNull(),
    expiresAt: time('expires_at').notNull(),
    updatedAt: time('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('membership_one_active').on(t.userId).where(sql`${t.status}='active'`),
    index('membership_due').on(t.status, t.expiresAt),
  ],
)

export const membershipPeriods = pgTable(
  'membership_periods',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    subscriptionId: uuid('subscription_id')
      .notNull()
      .references(() => membershipSubscriptions.id, { onDelete: 'cascade' }),
    userId: memberId(),
    method: method(),
    amount: integer('amount').notNull(),
    startsAt: time('starts_at').notNull(),
    endsAt: time('ends_at').notNull(),
    renewal: boolean('renewal').notNull(),
    autoRenewAuthorized: boolean('auto_renew_authorized').notNull(),
    rewardPoints: integer('reward_points').notNull().default(0),
    refundedAt: time('refunded_at'),
    createdAt: time('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique().on(t.subscriptionId, t.startsAt),
    index('membership_periods_user').on(t.userId, t.createdAt),
  ],
)

export const rewardPointAccounts = pgTable('reward_point_accounts', {
  userId: memberId().primaryKey(),
  balance: integer('balance').notNull().default(0),
  updatedAt: time('updated_at').notNull().defaultNow(),
})

export const rewardPointEntries = pgTable(
  'reward_point_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: memberId(),
    kind: varchar('kind', { length: 16 })
      .$type<'adjustment' | 'earn' | 'redeem' | 'refund'>()
      .notNull(),
    delta: integer('delta').notNull(),
    balanceAfter: integer('balance_after').notNull(),
    referenceId: uuid('reference_id').notNull(),
    createdAt: time('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique().on(t.userId, t.kind, t.referenceId),
    index('reward_point_entries_user').on(t.userId, t.createdAt),
  ],
)
