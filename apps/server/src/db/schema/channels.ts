import { sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core'
import { servers } from './servers'
import { users } from './users'

export const channelTypeEnum = pgEnum('channel_type', ['text', 'voice', 'announcement'])
export const channelKindEnum = pgEnum('channel_kind', ['server', 'dm', 'project'])

export const channels = pgTable(
  'channels',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: channelKindEnum('kind').default('server').notNull(),
    name: varchar('name', { length: 100 }).notNull(),
    type: channelTypeEnum('type').default('text').notNull(),
    serverId: uuid('server_id').references(() => servers.id, { onDelete: 'cascade' }),
    isShopSupport: boolean('is_shop_support').default(false).notNull(),
    supportUserId: uuid('support_user_id').references(() => users.id, { onDelete: 'set null' }),
    dmUserAId: uuid('dm_user_a_id').references(() => users.id, { onDelete: 'cascade' }),
    dmUserBId: uuid('dm_user_b_id').references(() => users.id, { onDelete: 'cascade' }),
    projectKey: text('project_key'),
    projectChannelKey: text('project_channel_key'),
    dmPairKey: varchar('dm_pair_key', { length: 80 }),
    topic: text('topic'),
    position: integer('position').default(0).notNull(),
    /** Private channels are only visible to explicitly added members */
    isPrivate: boolean('is_private').default(false).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    /** Last message timestamp for sorting by activity */
    lastMessageAt: timestamp('last_message_at', { withTimezone: true }),
    /** Soft archive flag */
    isArchived: boolean('is_archived').default(false).notNull(),
    /** Archive timestamp */
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    /** User id (string/uuid text) that archived the channel */
    archivedBy: varchar('archived_by', { length: 36 }),
  },
  (t) => ({
    supportScope: check(
      'channels_shop_support_scope',
      sql`(not ${t.isShopSupport} and ${t.supportUserId} is null) or (${t.isShopSupport} and ${t.kind}='server' and ${t.serverId} is not null and ${t.isPrivate})`,
    ),
    supportCustomer: uniqueIndex('channels_shop_support_customer')
      .on(t.serverId, t.supportUserId)
      .where(sql`${t.supportUserId} is not null`),
    projectChannel: unique('channels_project_channel_unique').on(t.projectKey, t.projectChannelKey),
    projectActiveName: uniqueIndex('channels_project_active_name')
      .on(t.projectKey, sql`lower(btrim(${t.name}))`)
      .where(sql`${t.projectKey} is not null and not ${t.isArchived}`),
    channelsServerIdIdx: index('channels_server_id_idx').on(t.serverId),
    channelsKindLastMessageIdx: index('channels_kind_last_message_idx').on(t.kind, t.lastMessageAt),
    channelsDmUserAIdx: index('channels_dm_user_a_idx').on(t.dmUserAId),
    channelsDmUserBIdx: index('channels_dm_user_b_idx').on(t.dmUserBId),
    channelsArchivedIdx: index('idx_channels_archived').on(t.serverId, t.isArchived, t.archivedAt),
  }),
)

export const projectChannelReads = pgTable(
  'project_channel_reads',
  {
    channelId: uuid('channel_id')
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    throughPosition: bigint('through_position', { mode: 'bigint' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.channelId, t.userId] })],
)
