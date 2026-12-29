import { sql } from 'drizzle-orm'
import {
  bigint,
  index,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import { users } from './users'

export const notificationInboxes = pgTable('notification_inboxes', {
  recipientId: uuid('recipient_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  lastPosition: bigint('last_position', { mode: 'bigint' }).notNull(),
})

export const notificationEntries = pgTable(
  'notification_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    recipientId: uuid('recipient_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    actorId: uuid('actor_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    position: bigint('position', { mode: 'bigint' }).notNull(),
    kind: text('kind').notNull(),
    resourceId: text('resource_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    readAt: timestamp('read_at', { withTimezone: true }),
  },
  (t) => [
    unique().on(t.recipientId, t.position),
    unique().on(t.recipientId, t.kind, t.actorId, t.resourceId),
    uniqueIndex('notification_single_message')
      .on(t.resourceId, t.recipientId)
      .where(sql`${t.kind} IN ('project.reply','project.mention')`),
    uniqueIndex('notification_single_account_message')
      .on(t.recipientId, t.resourceId)
      .where(sql`${t.kind} IN ('dm.message','message.mention','message.reply')`),
    index('notification_resource').on(t.resourceId, t.kind),
    index('notification_unread').on(t.recipientId, t.position).where(sql`${t.readAt} IS NULL`),
  ],
)
