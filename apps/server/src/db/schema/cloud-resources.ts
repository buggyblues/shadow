import { sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import type { AppLog, Application, AppRelease } from '../../lib/application-contract'
import type { AppEnvironment } from '../../lib/application-env'
import { channels } from './channels'
import { cloudDeployments } from './cloud'
import { hostings } from './harness-hostings'
import { users } from './users'

// Additive inventory. Existing deployments remain authoritative until cutover.
// Never copy configSnapshot, environment variables or kubeconfig into these tables.
export const cloudComputers = pgTable(
  'cloud_computers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    destroyedAt: timestamp('destroyed_at', { withTimezone: true }),
    workspaceId: uuid('workspace_id'),
    agentEnabled: boolean('agent_enabled').notNull().default(false),
    hostingId: uuid('hosting_id').references(() => hostings.id),
    app: jsonb('app').$type<Application>(),
    appGeneration: integer('app_generation').notNull().default(0),
    appActive: jsonb('app_active').$type<AppRelease>(),
    appHistory: jsonb('app_history').$type<AppRelease[]>().notNull().default([]),
    appLogs: jsonb('app_logs').$type<AppLog[]>().notNull().default([]),
    appNode: text('app_node'),
    appToken: uuid('app_token'),
    appUntil: timestamp('app_until', { withTimezone: true }),
    appFailed: integer('app_failed'),
    appEnv: jsonb('app_env').$type<AppEnvironment>(),
    appActiveEnv: jsonb('app_active_env').$type<AppEnvironment>(),
    appAlias: text('app_alias'),
    appAliasToken: text('app_alias_token'),
    appAliasUntil: timestamp('app_alias_until', { withTimezone: true }),
    appHeartbeat: timestamp('app_heartbeat', { withTimezone: true }),
    seedRevision: integer('seed_revision'),
    requestKey: text('request_key'),
    requestDigest: text('request_digest'),
    publicId: text('public_id').notNull(),
    currentDeploymentId: uuid('current_deployment_id').references(() => cloudDeployments.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('computer_verified_alias')
      .on(t.appAlias)
      .where(sql`${t.appAliasUntil} is not null`),
    uniqueIndex('computer_workspace_unique')
      .on(t.userId, t.workspaceId)
      .where(sql`${t.destroyedAt} is null`),
    unique('computer_request_unique').on(t.userId, t.requestKey),
    unique('computer_host_unique').on(t.hostingId),
    unique('cloud_computers_user_public_unique').on(t.userId, t.publicId),
    unique('cloud_computers_current_deployment_unique').on(t.currentDeploymentId),
  ],
)

export const cloudWorkspaces = pgTable(
  'cloud_workspaces',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    computerId: uuid('computer_id')
      .notNull()
      .references(() => cloudComputers.id, { onDelete: 'cascade' }),
    agentId: text('agent_id').notNull(),
    clusterKey: text('cluster_key').notNull(),
    namespace: text('namespace').notNull(),
    pvcName: text('pvc_name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('cloud_workspaces_computer_agent_unique').on(t.computerId, t.agentId),
    unique('cloud_workspaces_volume_unique').on(t.clusterKey, t.namespace, t.pvcName),
    unique('cloud_workspaces_binding_unique').on(t.computerId, t.agentId, t.id),
  ],
)

// One instance per deployment and workload. The workspace survives a redeploy.
export const cloudSandboxes = pgTable(
  'cloud_sandboxes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    computerId: uuid('computer_id')
      .notNull()
      .references(() => cloudComputers.id, { onDelete: 'cascade' }),
    deploymentId: uuid('deployment_id').references(() => cloudDeployments.id, {
      onDelete: 'set null',
    }),
    agentId: text('agent_id').notNull(),
    workspaceId: uuid('workspace_id'),
    backend: text('backend').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('cloud_sandboxes_deployment_agent_unique').on(t.deploymentId, t.agentId),
    foreignKey({
      name: 'cloud_sandboxes_workspace_fk',
      columns: [t.computerId, t.agentId, t.workspaceId],
      foreignColumns: [cloudWorkspaces.computerId, cloudWorkspaces.agentId, cloudWorkspaces.id],
    }),
  ],
)

export const workstations = pgTable('cloud_workstations', {
  computerId: uuid('computer_id')
    .primaryKey()
    .references(() => cloudComputers.id, { onDelete: 'cascade' }),
  generation: integer('generation').notNull().default(1),
  desired: text('desired').$type<'running' | 'sleeping' | 'stopped'>().notNull(),
  phase: text('phase').$type<'starting' | 'ready' | 'draining' | 'stopped' | 'failed'>().notNull(),
  cpu: integer('cpu').notNull(),
  memoryMiB: integer('memory_mib').notNull(),
  diskMiB: integer('disk_mib').notNull(),
  idleMinutes: integer('idle_minutes').notNull(),
  daemon: text('daemon'),
  token: uuid('token').unique(),
  epoch: integer('epoch'),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  lastActiveAt: timestamp('last_active_at', { withTimezone: true }),
  lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),
  driveLogins: boolean('drive_logins').notNull().default(false),
  privateDriveId: uuid('private_drive_id'),
  retainHome: boolean('retain_home'),
  homeCheckpoint: uuid('home_checkpoint'),
  homeSavedAt: timestamp('home_saved_at', { withTimezone: true }),
  issue: text('issue').$type<'start_failed' | 'save_failed' | 'lease_lost'>(),
  nextCheck: timestamp('next_check', { withTimezone: true }).notNull().defaultNow(),
})

export const computerDrives = pgTable(
  'cloud_computer_drives',
  {
    computerId: uuid('computer_id')
      .primaryKey()
      .references(() => workstations.computerId, { onDelete: 'cascade' }),
    userId: uuid('user_id').notNull(),
    workspaceId: uuid('workspace_id').notNull(),
    diskId: uuid('disk_id').notNull().unique(),
    daemon: text('daemon').notNull(),
    capacityMiB: integer('capacity_mib').notNull(),
    maxEntries: integer('max_entries').notNull(),
    wrappedKey: text('wrapped_key'),
    pending: boolean('pending').notNull().default(false),
    checkpoint: bigint('checkpoint', { mode: 'number' }).notNull().default(0),
    logicalBytes: bigint('logical_bytes', { mode: 'number' }).notNull().default(0),
    physicalBytes: bigint('physical_bytes', { mode: 'number' }).notNull().default(0),
    entries: integer('entries').notNull().default(1),
    syncedAt: timestamp('synced_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('cloud_drive_daemon_idx').on(t.daemon), index('cloud_drive_owner').on(t.userId)],
)

export const retiredDrives = pgTable('cloud_retired_drives', {
  diskId: uuid('disk_id').primaryKey(),
  daemon: text('daemon').notNull(),
  retiredAt: timestamp('retired_at', { withTimezone: true }).notNull().defaultNow(),
})

export const drivePlans = pgTable('cloud_drive_plans', {
  userId: uuid('user_id').primaryKey(),
  capacityMiB: integer('capacity_mib').notNull(),
  maxEntries: integer('max_entries').notNull(),
  maxDrives: integer('max_drives').notNull(),
})

export const accessNodes = pgTable('cloud_access_nodes', {
  daemon: text('daemon').primaryKey(),
  usersAllowed: jsonb('users_allowed').$type<string[]>().notNull(),
  driveBudgetMiB: bigint('drive_budget_mib', { mode: 'number' }).notNull().default(0),
  driveFreeMiB: bigint('drive_free_mib', { mode: 'number' }).notNull().default(0),
  slots: integer('slots').notNull(),
  cpu: integer('cpu').notNull(),
  memoryMiB: integer('memory_mib').notNull(),
  diskMiB: integer('disk_mib').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
})

export const agentTurns = pgTable(
  'cloud_agent_turns',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    computerId: uuid('computer_id')
      .notNull()
      .references(() => cloudComputers.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    clientId: uuid('client_id').notNull(),
    triggerId: uuid('trigger_id'),
    applicationSessionId: uuid('application_session_id'),
    messageId: uuid('message_id'),
    origin: text('origin')
      .$type<'project' | 'application' | 'im' | 'schedule' | 'webhook'>()
      .notNull(),
    input: text('input').notNull(),
    revision: integer('revision').notNull(),
    status: text('status')
      .$type<
        'queued' | 'running' | 'saving' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
      >()
      .notNull()
      .default('queued'),
    claimId: uuid('claim_id'),
    lease: uuid('lease'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    generation: integer('generation').notNull().default(0),
    eventSeq: integer('event_seq').notNull().default(0),
    eventDigest: text('event_digest'),
    reply: text('reply').notNull().default(''),
    activity: text('activity').notNull().default(''),
    checkpoint: integer('checkpoint'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('agent_client_receipt').on(t.computerId, t.clientId),
    uniqueIndex('agent_one_claim').on(t.computerId).where(sql`${t.status} in ('running','saving')`),
    uniqueIndex('agent_claim_receipt').on(t.computerId, t.claimId),
  ],
)

const instant = (name: string) => timestamp(name, { withTimezone: true })
export const agentTriggers = pgTable(
  'cloud_agent_triggers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    computerId: uuid('computer_id')
      .notNull()
      .references(() => cloudComputers.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<'schedule' | 'webhook' | 'im'>().notNull(),
    prompt: text('prompt').notNull().default(''),
    intervalMinutes: integer('interval_minutes'),
    channelId: uuid('channel_id').references(() => channels.id, { onDelete: 'cascade' }),
    secretDigest: text('secret_digest'),
    active: boolean('active').notNull().default(true),
    version: integer('version').notNull().default(1),
    nextRunAt: instant('next_run_at'),
    lastRunAt: instant('last_run_at'),
    lastTurnId: uuid('last_turn_id').references(() => agentTurns.id, { onDelete: 'set null' }),
    issue: text('issue'),
    createdAt: instant('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('agent_room_link').on(t.userId, t.channelId).where(sql`${t.kind}='im'`),
    uniqueIndex('agent_project_room').on(t.computerId).where(sql`${t.kind}='im'`),
  ],
)

export const applicationSessions = pgTable('cloud_application_sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  computerId: uuid('computer_id')
    .notNull()
    .references(() => cloudComputers.id, { onDelete: 'cascade' }),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  challenge: text('challenge').notNull().unique(),
  createdAt: instant('created_at').notNull().defaultNow(),
  expiresAt: instant('expires_at').notNull().default(sql`now()+interval '1 hour'`),
  revokedAt: instant('revoked_at'),
})

export const studioHostings = pgTable(
  'cloud_studio_hostings',
  {
    computerId: uuid('computer_id')
      .notNull()
      .references(() => cloudComputers.id, { onDelete: 'cascade' }),
    hostingId: uuid('hosting_id')
      .primaryKey()
      .references(() => hostings.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    projectId: text('project_id').notNull(),
    botId: text('bot_id').notNull(),
    computerAccess: text('computer_access', { enum: ['isolated', 'workspace', 'desktop'] })
      .notNull()
      .default('isolated'),
    intent: uuid('intent').notNull(),
    revision: integer('revision').notNull(),
    model: text('model').notNull(),
    requestDigest: text('request_digest').notNull(),
    revokedAt: instant('revoked_at'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      'cloud_studio_computer_access',
      sql`${t.computerAccess} in ('isolated','workspace','desktop')`,
    ),
    index('cloud_studio_active_computer').on(t.computerId).where(sql`${t.revokedAt} is null`),
    unique().on(t.projectId, t.botId),
    unique().on(t.projectId, t.userId, t.intent),
  ],
)
