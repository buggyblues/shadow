import { sql } from 'drizzle-orm'
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import type { AppEnvironment } from '../../lib/application-env'
import type { AppAccess, AppBuild, AppIntent, AppPhase } from '../../lib/computer-apps'
import { cloudComputers } from './cloud-resources'
import { users } from './users'

const date = (name: string) => timestamp(name, { withTimezone: true })
export const computerApps = pgTable(
  'cloud_computer_apps',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    computerId: uuid('computer_id')
      .notNull()
      .references(() => cloudComputers.id),
    sourceName: text('source_name').notNull(),
    name: text('name').notNull(),
    generation: integer('generation').notNull().default(1),
    version: integer('version').notNull().default(0),
    phase: text('phase').notNull().$type<AppPhase>(),
    audience: text('audience').$type<AppAccess['scope']>().notNull().default('private'),
    projectKey: text('project_key'),
    accessEpoch: integer('access_epoch').notNull().default(1),
    active: jsonb('current_release').$type<AppBuild>(),
    history: jsonb('history').$type<AppBuild[]>().notNull().default([]),
    environment: jsonb('environment').$type<AppEnvironment>(),
    pending: jsonb('pending').$type<AppIntent>(),
    issue: text('issue'),
    alias: text('alias'),
    challenge: text('challenge'),
    verifiedUntil: date('verified_until'),
    checkAt: date('check_at').defaultNow(),
    createdAt: date('created_at').notNull().defaultNow(),
    updatedAt: date('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('computer_app_name').on(t.computerId, sql`lower(${t.name})`),
    index('computer_app_owner').on(t.userId, t.computerId, t.createdAt.desc(), t.id),
    uniqueIndex('computer_app_alias').on(t.alias).where(sql`${t.verifiedUntil} is not null`),
    index('computer_app_dispatch').on(t.checkAt).where(sql`${t.pending} is not null`),
  ],
)
export type ComputerApplication = typeof computerApps.$inferSelect

export const appReceipts = pgTable(
  'cloud_app_receipts',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    requestId: uuid('request_id').notNull(),
    fingerprint: text('fingerprint').notNull(),
    appId: uuid('app_id').notNull(),
    generation: integer('generation').notNull(),
    createdAt: date('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.requestId] })],
)

export const appVisits = pgTable(
  'cloud_app_visits',
  {
    digest: text('digest').primaryKey(),
    appId: uuid('app_id')
      .notNull()
      .references(() => computerApps.id, { onDelete: 'cascade' }),
    actorId: uuid('actor_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(),
    epoch: integer('epoch').notNull(),
    host: text('host').notNull(),
    exchanged: boolean('exchanged').notNull().default(false),
    expiresAt: date('expires_at').notNull(),
  },
  (t) => [
    index('computer_app_visits_expiry').on(t.expiresAt),
    index('computer_app_visits_target').on(t.appId),
  ],
)
