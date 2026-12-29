import { index, integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { cloudComputers } from './cloud-resources'
import { users } from './users'

export const accessTickets = pgTable(
  'cloud_access_tickets',
  {
    digest: text('digest').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    computerId: uuid('computer_id')
      .notNull()
      .references(() => cloudComputers.id, { onDelete: 'cascade' }),
    // Keep the original value even when a failover replaces the lease token.
    leaseToken: uuid('lease_token').notNull(),
    generation: integer('generation').notNull(),
    mode: text('mode').notNull(),
    port: integer('port'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [index('cloud_access_expiry').on(t.expiresAt)],
)
