import { sql } from 'drizzle-orm'
import { index, pgTable, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { users } from './users'
import { channels } from './channels'
import { threads } from './threads'

export const conversationReads = pgTable(
  'conversation_reads',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    channelId: uuid('channel_id')
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    threadId: uuid('thread_id').references(() => threads.id, { onDelete: 'cascade' }),
    throughMessageId: uuid('through_message_id').notNull(),
    throughCreatedAt: timestamp('through_created_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    readAt: timestamp('read_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  },
  (t) => [
    uniqueIndex('conversation_reads_root')
      .on(t.channelId, t.userId)
      .where(sql`${t.threadId} IS NULL`),
    uniqueIndex('conversation_reads_thread')
      .on(t.threadId, t.channelId, t.userId)
      .where(sql`${t.threadId} IS NOT NULL`),
    index('conversation_reads_user').on(t.userId),
  ],
)
