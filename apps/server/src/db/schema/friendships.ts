import { sql } from 'drizzle-orm'
import { check, index, pgEnum, pgTable, timestamp, unique, uuid } from 'drizzle-orm/pg-core'
import { users } from './users'

export const friendshipStatusEnum = pgEnum('friendship_status', ['pending', 'accepted', 'blocked'])

export const friendships = pgTable(
  'friendships',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    requesterId: uuid('requester_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    addresseeId: uuid('addressee_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    blockedById: uuid('blocked_by_id'),
    status: friendshipStatusEnum('status').default('pending').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    check(
      'friendships_block_owner',
      sql`${t.blockedById} IS NULL OR (${t.status}='blocked' AND ${t.blockedById}=${t.requesterId} AND ${t.requesterId}<>${t.addresseeId})`,
    ),
    index('friendships_user_blocks')
      .on(t.blockedById, t.updatedAt, t.id)
      .where(sql`${t.blockedById} IS NOT NULL`),
    unique('friendships_pair').on(t.requesterId, t.addresseeId),
    index('friendships_requester_id_idx').on(t.requesterId),
    index('friendships_addressee_id_idx').on(t.addresseeId),
    index('friendships_status_idx').on(t.status),
  ],
)
