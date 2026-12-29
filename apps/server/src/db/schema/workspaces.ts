import {
  index,
  uniqueIndex,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core'
import { servers } from './servers'
import { users } from './users'

export const workspaceNodeKindEnum = pgEnum('workspace_node_kind', ['dir', 'file'])

export const workspaces = pgTable(
  'workspaces',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    serverId: uuid('server_id')
      .notNull()
      .references(() => servers.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 255 }).notNull(),
    description: text('description'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    workspacesServerIdIdx: index('workspaces_server_id_idx').on(t.serverId),
    byServer: uniqueIndex('workspaces_one_per_server').on(t.serverId),
  }),
)

export const workspaceNodes = pgTable(
  'workspace_nodes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    parentId: uuid('parent_id'),
    kind: workspaceNodeKindEnum('kind').notNull(),
    name: varchar('name', { length: 500 }).notNull(),
    path: text('path').notNull(),
    pos: integer('pos').default(0).notNull(),
    ext: varchar('ext', { length: 50 }),
    mime: varchar('mime', { length: 255 }),
    sizeBytes: integer('size_bytes'),
    contentRef: text('content_ref'),
    previewUrl: text('preview_url'),
    flags: jsonb('flags').$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    workspaceNodesWorkspaceIdIdx: index('workspace_nodes_workspace_id_idx').on(t.workspaceId),
    workspaceNodesParentIdIdx: index('workspace_nodes_parent_id_idx').on(t.parentId),
  }),
)

export const mediaUploadOrigins = pgTable(
  'media_upload_origins',
  {
    contentRef: text('content_ref').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({ byOwner: index('media_upload_origins_user').on(t.userId) }),
)

export const workspaceRecoveries = pgTable('workspace_recoveries', {
  sourceId: uuid('source_id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  folderId: uuid('folder_id').notNull(),
  sourceRecord: jsonb('source_record').notNull(),
  recoveredAt: timestamp('recovered_at', { withTimezone: true }).defaultNow().notNull(),
})
