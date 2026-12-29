import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core'
import type { HarnessRelease } from '../../lib/harness-contract'
import type { WorkspaceManifest } from '../../lib/workspace-objects'
import { users } from './users'

const time = (name: string) => timestamp(name, { withTimezone: true })
export const hostings = pgTable(
  'cloud_hostings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    cpu: integer('cpu').notNull().default(2),
    memoryMiB: integer('memory_mib').notNull().default(1536),
    diskMiB: integer('disk_mib').notNull().default(0),
    idleMinutes: integer('idle_minutes').notNull().default(0),
    lastActiveAt: time('last_active_at'),
    sleeping: boolean('sleeping').notNull().default(false),
    name: text('name').notNull(),
    desired: text('desired')
      .$type<'running' | 'draining' | 'stopped'>()
      .notNull()
      .default('stopped'),
    revision: integer('revision').notNull().default(1),
    generation: integer('generation').notNull().default(1),
    daemon: text('daemon'),
    phase: text('phase')
      .$type<'starting' | 'ready' | 'draining' | 'stopped' | 'failed'>()
      .notNull()
      .default('stopped'),
    observedRevision: integer('observed_revision'),
    observedGeneration: integer('observed_generation'),
    heartbeatAt: time('heartbeat_at'),
    failures: integer('failures').notNull().default(0),
    nextCheck: time('next_check').notNull().defaultNow(),
    createdAt: time('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('cloud_hostings_owner').on(t.userId),
    index('cloud_hostings_page').on(t.userId, t.createdAt.desc(), t.id.desc()),
    index('cloud_hostings_check').on(t.nextCheck),
  ],
)
export const hostingRevisions = pgTable(
  'cloud_hosting_revisions',
  {
    hostingId: uuid('hosting_id')
      .notNull()
      .references(() => hostings.id, { onDelete: 'cascade' }),
    revision: integer('revision').notNull(),
    release: jsonb('release').$type<HarnessRelease>().notNull(),
    createdAt: time('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.hostingId, t.revision] })],
)
export const hostingOperations = pgTable(
  'cloud_hosting_operations',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    requestKey: text('request_key').notNull(),
    id: uuid('id').defaultRandom().notNull().unique(),
    digest: text('digest').notNull(),
    hostingId: uuid('hosting_id')
      .notNull()
      .references(() => hostings.id, { onDelete: 'cascade' }),
    generation: integer('generation').notNull(),
    revision: integer('revision').notNull(),
    createdAt: time('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.requestKey] })],
)

// Published independently while the supervisor holds the hosting row lock.
export const harnessCheckpoints = pgTable(
  'cloud_harness_checkpoints',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    hostingId: uuid('hosting_id').notNull(),
    identity: text('identity').notNull(),
    revision: integer('revision').notNull(),
    ticket: uuid('ticket').notNull(),
    daemon: text('daemon').notNull(),
    volume: text('volume').notNull(),
    runtimeOwner: uuid('runtime_owner'),
    manifest: jsonb('manifest').$type<WorkspaceManifest>().notNull(),
    createdAt: time('created_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.hostingId, t.identity, t.revision] }),
    index('harness_checkpoint_recent').on(
      t.userId,
      t.hostingId,
      t.createdAt.desc(),
      t.revision.desc(),
    ),
  ],
)

export const harnessNodes = pgTable('cloud_harness_nodes', {
  daemon: text('daemon').primaryKey(),
  cpu: integer('cpu').notNull().default(0),
  memoryMiB: integer('memory_mib').notNull().default(0),
  diskMiB: integer('disk_mib').notNull().default(0),
  slots: integer('slots').notNull(),
  studio: jsonb('studio').$type<{
    release: HarnessRelease
    rollouts?: HarnessRelease[]
    drivers?: string[]
    users: string[]
  }>(),
  offers: jsonb('offers').$type<Record<string, string>>().notNull(),
  expiresAt: time('expires_at').notNull(),
})
export const harnessLeases = pgTable(
  'cloud_harness_leases',
  {
    hostingId: uuid('hosting_id')
      .primaryKey()
      .references(() => hostings.id, { onDelete: 'cascade' }),
    daemon: text('daemon').notNull(),
    workspaceRevision: integer('workspace_revision'),
    runtimeOwner: uuid('runtime_owner'),
    studioCredentialHash: text('studio_credential_hash'),
    token: uuid('token').notNull().unique(),
    identity: text('identity').notNull(),
    expiresAt: time('expires_at').notNull(),
  },
  (t) => [index('cloud_harness_leases_daemon').on(t.daemon, t.expiresAt)],
)
