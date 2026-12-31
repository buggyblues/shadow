import { sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core'
import { channels } from './channels'
import { threads } from './threads'
import { users } from './users'

export interface MessageMentionMetadata {
  kind: 'user' | 'bot' | 'app' | 'channel' | 'server' | 'here' | 'everyone'
  targetId: string
  token: string
  label: string
  range?: { start: number; end: number }
  serverId?: string
  serverSlug?: string | null
  serverName?: string | null
  channelId?: string
  channelName?: string | null
  appId?: string
  appKey?: string
  appName?: string | null
  iconUrl?: string | null
  userId?: string
  username?: string | null
  displayName?: string | null
  avatarUrl?: string | null
  isBot?: boolean
  isPrivate?: boolean
}

export type MessageCardMetadata = {
  id?: string
  kind: string
  version?: number
  title?: string
  data?: Record<string, unknown>
} & Record<string, unknown>

/**
 * Message metadata structure.
 * Can contain various metadata like agent chain info, custom data, etc.
 */
export interface MessageMetadata {
  /** Structured user/channel/server mentions resolved and permission-checked at send time. */
  mentions?: MessageMentionMetadata[]
  /** Unified extensible message cards. New card-like surfaces should use this field. */
  cards?: MessageCardMetadata[]
  /** Custom metadata extensions */
  [key: string]: unknown
}

export const messages = pgTable(
  'messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    content: text('content').notNull(),
    channelId: uuid('channel_id')
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    authorId: uuid('author_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    threadId: uuid('thread_id').references(() => threads.id, { onDelete: 'set null' }),
    replyToId: uuid('reply_to_id'),
    projectRequestId: uuid('project_request_id'),
    projectThreadRootId: uuid('project_thread_root_id'),
    projectPosition: bigint('project_position', { mode: 'bigint' }),
    projectRevision: integer('project_revision').default(1).notNull(),
    projectDeletedAt: timestamp('project_deleted_at', { withTimezone: true }),
    projectMentions: uuid('project_mentions').array().notNull().default(sql`'{}'::uuid[]`),
    projectInputHash: text('project_input_hash'),
    projectReference: jsonb('project_reference').$type<{ pageId: string; nodeId?: string }>(),
    isEdited: boolean('is_edited').default(false).notNull(),
    isPinned: boolean('is_pinned').default(false).notNull(),
    /** Metadata for agent chains, custom data, etc. */
    metadata: jsonb('metadata').$type<MessageMetadata>(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    projectReplies: index('messages_project_replies')
      .on(t.channelId, t.replyToId)
      .where(sql`${t.projectPosition} is not null and ${t.replyToId} is not null`),
    projectThread: index('messages_project_thread')
      .on(t.channelId, t.projectThreadRootId, t.projectPosition)
      .where(sql`${t.projectThreadRootId} is not null`),
    projectPins: index('messages_project_pins')
      .on(t.channelId, t.projectPosition)
      .where(
        sql`${t.projectPosition} is not null and ${t.isPinned} and ${t.projectDeletedAt} is null`,
      ),
    projectRequest: uniqueIndex('messages_project_request')
      .on(t.channelId, t.authorId, t.projectRequestId)
      .where(sql`${t.projectRequestId} IS NOT NULL`),
    projectPosition: uniqueIndex('messages_project_position')
      .on(t.channelId, t.projectPosition)
      .where(sql`${t.projectPosition} IS NOT NULL`),
    messagesChannelIdIdx: index('messages_channel_id_idx').on(t.channelId),
    messagesThreadIdIdx: index('messages_thread_id_idx').on(t.threadId),
    messagesCreatedAtIdx: index('messages_created_at_idx').on(t.createdAt),
    messagesChannelRootCreatedAtDescIdx: index('messages_channel_root_created_at_desc_idx')
      .on(t.channelId, t.createdAt.desc())
      .where(sql`${t.threadId} IS NULL`),
    messagesThreadCreatedAtDescIdx: index('messages_thread_created_at_desc_idx')
      .on(t.threadId, t.createdAt.desc())
      .where(sql`${t.threadId} IS NOT NULL`),
  }),
)

export const taskCardReadStates = pgTable(
  'task_card_read_states',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    messageId: uuid('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    cardId: varchar('card_id', { length: 80 }).notNull(),
    readAt: timestamp('read_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    taskCardReadStatesUserMessageCardUnique: uniqueIndex(
      'task_card_read_states_user_message_card_unique',
    ).on(t.userId, t.messageId, t.cardId),
    taskCardReadStatesMessageIdx: index('task_card_read_states_message_idx').on(t.messageId),
    taskCardReadStatesUserIdx: index('task_card_read_states_user_idx').on(t.userId),
  }),
)
