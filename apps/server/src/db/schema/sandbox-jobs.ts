import { sql } from 'drizzle-orm'
import {
  bigint,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core'
import type { ExecutionResult, WorkspaceRef } from '../../lib/sandbox-contract'
import type { WorkspaceManifest } from '../../lib/workspace-objects'
import type { FileTree } from '../../lib/workspace-paths'
import { users } from './users'

const time = (name: string) => timestamp(name, { withTimezone: true })
export const sandboxJobs = pgTable(
  'cloud_sandbox_jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    requestKey: text('request_key').notNull(),
    digest: text('digest').notNull(),
    task: text('task').$type<'text-stats' | 'node' | 'python'>().notNull(),
    workspace: jsonb('workspace').$type<WorkspaceRef>(),
    writeStatus: text('write_status').$type<
      'saved' | 'conflict' | 'limit' | 'missing' | 'storage_error'
    >(),
    input: text('input'),
    timeoutSeconds: integer('timeout_seconds').notNull(),
    status: text('status')
      .$type<'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'timed_out'>()
      .notNull()
      .default('queued'),
    runner: text('runner'),
    lease: uuid('lease'),
    leaseUntil: time('lease_until'),
    queueUntil: time('queue_until'),
    artifactExpiresAt: time('artifact_expires_at'),
    artifactBytes: integer('artifact_bytes').notNull().default(0),
    cleanupRequestedAt: time('cleanup_requested_at'),
    createdAt: time('created_at').defaultNow().notNull(),
    startedAt: time('started_at'),
    deadlineAt: time('deadline_at'),
    cancelRequestedAt: time('cancel_requested_at'),
    completedAt: time('completed_at'),
    artifact: jsonb('artifact').$type<
      { bytes: number; words: number; lines: number } | ExecutionResult
    >(),
  },
  (t) => [
    unique('sandbox_job_request').on(t.userId, t.requestKey),
    index('sandbox_job_queue').on(t.status, t.createdAt),
    index('sandbox_job_expiry').on(t.leaseUntil).where(sql`${t.status} = 'running'`),
    index('sandbox_job_cleanup')
      .on(t.runner, t.cleanupRequestedAt)
      .where(sql`${t.cleanupRequestedAt} is not null`),
    index('sandbox_job_pending')
      .on(t.userId, t.status)
      .where(sql`${t.status} in ('queued','running') or ${t.artifactBytes}>0`),
    index('sandbox_job_stale').on(t.queueUntil).where(sql`${t.status}='queued'`),
    index('sandbox_job_results').on(t.artifactExpiresAt).where(sql`${t.artifactBytes}>0`),
    index('sandbox_job_recovery').on(t.runner, t.leaseUntil),
    index('sandbox_workspace_jobs')
      .on(t.userId, sql`lower(${t.workspace}->>'workspaceId')`, t.createdAt.desc(), t.id)
      .where(sql`${t.workspace} IS NOT NULL`),
  ],
)

export const sandboxSnapshots = pgTable(
  'sandbox_snapshots',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    workspaceId: uuid('workspace_id').notNull(),
    revision: integer('revision').notNull(),
    name: text('name').notNull(),
    files: jsonb('files').$type<ExecutionResult['files']>(),
    manifest: jsonb('manifest').$type<WorkspaceManifest>(),
    fileTree: jsonb('file_tree').$type<FileTree>(),
    createdAt: time('created_at').defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.workspaceId, t.revision] }),
    index('sandbox_workspace_heads').on(t.userId, t.workspaceId, t.revision.desc()),
  ],
)

// Snapshot, checkpoint and private message attachment triggers count
// retained versions. Identical bytes under the same owner count once.
export const workspaceUsage = pgTable('workspace_usage', {
  userId: uuid('user_id').primaryKey(),
  bytes: bigint('bytes', { mode: 'number' }).notNull(),
  objects: bigint('objects', { mode: 'number' }).notNull(),
  versions: bigint('versions', { mode: 'number' }).notNull(),
})

export const workspaceObjectRefs = pgTable(
  'workspace_object_refs',
  {
    userId: uuid('user_id').notNull(),
    sha256: text('sha256').notNull(),
    bytes: bigint('bytes', { mode: 'number' }).notNull(),
    refs: bigint('refs', { mode: 'number' }).notNull(),
    storedRefs: bigint('stored_refs', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.sha256] })],
)

export const workspaceGcStatus = pgTable(
  'workspace_gc_status',
  {
    bucket: text('bucket').notNull(),
    mode: text('mode').$type<'dry-run' | 'apply'>().notNull(),
    lastAttemptAt: time('last_attempt_at').notNull(),
    lastSuccessAt: time('last_success_at'),
    outcome: text('outcome').$type<'ok' | 'failed'>().notNull(),
    revisions: integer('revisions').notNull(),
    objects: integer('objects').notNull(),
  },
  (t) => [primaryKey({ columns: [t.bucket, t.mode] })],
)
