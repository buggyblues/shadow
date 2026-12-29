import { sql } from 'drizzle-orm'
import {
  boolean,
  check,
  index,
  uniqueIndex,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core'
import { oauthApps } from './oauth'
import { users } from './users'

export const agentStatusEnum = pgEnum('agent_status', ['running', 'stopped', 'error'])

export const agents = pgTable(
  'agents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kernelType: varchar('kernel_type', { length: 50 }).notNull(),
    config: jsonb('config').$type<Record<string, unknown>>().default({}).notNull(),
    containerId: varchar('container_id', { length: 100 }),
    status: agentStatusEnum('status').default('stopped').notNull(),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    oauthAppId: uuid('oauth_app_id').references(() => oauthApps.id, { onDelete: 'set null' }),
    lastHeartbeat: timestamp('last_heartbeat', { withTimezone: true }),
    totalOnlineSeconds: integer('total_online_seconds').default(0).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    noCredentials: check(
      'agents_config_no_credentials',
      sql`not (${t.config} ?| array['lastToken','lastTokenHash','lastTokenIssuedAt','credentialRevokedAt'])`,
    ),
    agentsOwnerIdIdx: index('agents_owner_id_idx').on(t.ownerId),
    agentsUserIdIdx: uniqueIndex('agents_user_id_idx').on(t.userId),
  }),
)

// Migration evidence only. Runtime authorization reads agents and the active OAuth grant.
export const botOriginExceptions = pgTable('bot_origin_exceptions', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  previousParentId: uuid('previous_parent_id'),
  previousAppId: uuid('previous_app_id'),
  bindingAppId: uuid('binding_app_id'),
  writerId: uuid('writer_id'),
})

export const botIdentityHistory = pgTable('buddy_identity_history', {
  agentId: uuid('agent_id')
    .primaryKey()
    .references(() => agents.id, { onDelete: 'cascade' }),
  previousGrants: jsonb('previous_grants').notNull().default([]),
  previousUserId: uuid('previous_user_id').notNull(),
  userId: uuid('user_id').notNull(),
  ownerId: uuid('owner_id').notNull(),
  appId: uuid('app_id'),
  reconciled: boolean('reconciled').notNull(),
})

export const agentCredentials = pgTable(
  'agent_credentials',
  {
    agentId: uuid('agent_id')
      .primaryKey()
      .references(() => agents.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    digest: varchar('digest', { length: 64 }).notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => ({
    owner: index('agent_credentials_owner_idx').on(t.ownerId),
    bounds: check(
      'agent_credential_bounds',
      sql`${t.expiresAt} > ${t.issuedAt} and ${t.digest} ~ '^[a-f0-9]{64}$' and ${t.ownerId} <> ${t.userId}`,
    ),
  }),
)
