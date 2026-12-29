import { boolean, index, integer, pgTable, timestamp, uuid, varchar } from 'drizzle-orm/pg-core'
import { users } from './users'
import { walletTransactions } from './shops'
const time = (name: string) => timestamp(name, { withTimezone: true })

export const emailChallenges = pgTable(
  'account_email_challenges',
  {
    subjectHash: varchar('subject_hash', { length: 64 }).primaryKey(),
    challengeId: uuid('challenge_id').notNull().defaultRandom(),
    digest: varchar('digest', { length: 64 }).notNull(),
    attempts: integer('attempts').notNull().default(0),
    issuedAt: time('issued_at').notNull().defaultNow(),
    expiresAt: time('expires_at').notNull(),
    consumedAt: time('consumed_at'),
  },
  (t) => [index('account_email_challenges_expiry').on(t.expiresAt)],
)

export const accountMailboxes = pgTable('account_mailboxes', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  address: varchar('address', { length: 255 }).notNull(),
  verifiedAt: time('verified_at').notNull(),
  receiptEmail: boolean('receipt_email').notNull().default(false),
  consentId: uuid('consent_id').notNull().defaultRandom(),
  updatedAt: time('updated_at').notNull().defaultNow(),
})

export const walletReceipts = pgTable(
  'wallet_receipt_outbox',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    transactionId: uuid('transaction_id')
      .notNull()
      .unique()
      .references(() => walletTransactions.id, { onDelete: 'cascade' }),
    consentId: uuid('consent_id').notNull(),
    state: varchar('state', { length: 12 })
      .$type<'pending' | 'sending' | 'sent' | 'skipped' | 'failed'>()
      .notNull()
      .default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: time('next_attempt_at').notNull().defaultNow(),
    leaseId: uuid('lease_id'),
    createdAt: time('created_at').notNull().defaultNow(),
    sentAt: time('sent_at'),
    failureCode: varchar('failure_code', { length: 48 }),
  },
  (t) => [
    index('wallet_receipt_due').on(t.state, t.nextAttemptAt),
    index('wallet_receipt_user').on(t.userId, t.createdAt),
  ],
)

export const accountRecovery = pgTable(
  'account_password_recoveries',
  {
    userId: uuid('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: varchar('token_hash', { length: 64 }).notNull().unique(),
    credentialTag: varchar('credential_tag', { length: 64 }).notNull(),
    issuedAt: time('issued_at').notNull().defaultNow(),
    expiresAt: time('expires_at').notNull(),
  },
  (t) => [index('account_recovery_expiry').on(t.expiresAt)],
)
