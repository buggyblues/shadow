import { and, eq, gt, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { Database } from '../../../db'
import { workspaceObjectRefs as refs } from '../../../db/schema'
import { workspaceBucket, workspaceClient } from '../../../lib/workspace-objects'
import { lockOwner, tryLockWorkspaceSweep } from './workspace-quota.service'

// Keep all live heads and every revision reachable by a job, a pinned seed,
// an app (including rollback targets), or a mounted Harness. Do not filter
// out computer tombstones: their recovery references are still authoritative.
function candidates(userId: string, cutoff: string) {
  return sql`
    pins as (
      select lower(workspace->>'workspaceId') as id, (workspace->>'revision')::int as revision
      from cloud_sandbox_jobs where user_id=${userId} and status in ('queued','running')
      union all
      select c.workspace_id::text, r.revision from cloud_computers c
      cross join lateral (
        select c.seed_revision as revision
        union all select (c.app->>'revision')::int
        union all select (c.app_active->>'revision')::int
        union all select (a.app->>'revision')::int from jsonb_array_elements(c.app_history) as a(app)
        union all select l.workspace_revision from cloud_harness_leases l
          where l.hosting_id=c.hosting_id and l.expires_at>now()
      ) r where c.user_id=${userId} and r.revision is not null
    ), snapshots as (
      select s.workspace_id, s.revision, s.manifest from sandbox_snapshots s
      where s.user_id=${userId} and s.created_at < ${cutoff}::timestamptz
      and exists (select 1 from sandbox_snapshots n where n.user_id=s.user_id
        and n.workspace_id=s.workspace_id and n.revision>s.revision)
      and not exists (select 1 from pins p where p.id=s.workspace_id::text and p.revision=s.revision)
      order by s.workspace_id, s.revision limit 500
    ), checkpoints as (
      select c.hosting_id, c.identity, c.revision, c.manifest from cloud_harness_checkpoints c
      where c.user_id=${userId} and c.created_at < ${cutoff}::timestamptz
      and exists (select 1 from cloud_harness_checkpoints n where n.user_id=c.user_id
        and n.hosting_id=c.hosting_id and n.identity=c.identity and n.revision>c.revision)
      order by c.hosting_id, c.identity, c.revision limit 500
    )`
}

// Dry runs use the same retained set without issuing a DELETE or executing a
// write trigger. Object eligibility is evaluated for each storage page below.
async function prune(db: Database, cutoff: string, dryRun: boolean) {
  let revisions = 0
  let after: string | undefined
  for (;;) {
    const owners = await db.execute<{ id: string }>(sql`
      select user_id as id from (
        select user_id from sandbox_snapshots where created_at < ${cutoff}::timestamptz
        union select user_id from cloud_harness_checkpoints where created_at < ${cutoff}::timestamptz
      ) o ${after ? sql`where user_id > ${after}` : sql``}
      order by user_id limit 100`)
    for (const { id } of owners) {
      revisions += await db.transaction(async (tx) => {
        await lockOwner(tx, id)
        const targets = candidates(id, cutoff)
        if (dryRun) {
          const [count] = await tx.execute<{ n: number }>(sql`
            with ${targets}
            select ((select count(*) from snapshots) + (select count(*) from checkpoints))::int as n`)
          if (!count) throw Error('Workspace preview failed')
          return count.n
        }
        const [count] = await tx.execute<{ n: number }>(sql`
          with ${targets}, dropped_snapshots as (
            delete from sandbox_snapshots s using snapshots d
            where s.user_id=${id} and s.workspace_id=d.workspace_id and s.revision=d.revision returning 1
          ), dropped_checkpoints as (
            delete from cloud_harness_checkpoints c using checkpoints d
            where c.user_id=${id} and c.hosting_id=d.hosting_id and c.identity=d.identity
              and c.revision=d.revision returning 1
          )
          select ((select count(*) from dropped_snapshots) + (select count(*) from dropped_checkpoints))::int as n`)
        if (!count) throw Error('Workspace pruning failed')
        return count.n
      })
      after = id
    }
    if (owners.length < 100) return revisions
  }
}

export async function collectWorkspaceStorage(db: Database, now = Date.now(), dryRun = false) {
  const bucket = workspaceBucket()
  if (!bucket || bucket === process.env.SHADOW_CREATIVE_BUCKET)
    throw Error('Dedicated workspace bucket required')
  const days = z.coerce
    .number()
    .int()
    .min(1)
    .max(36500)
    .parse(process.env.SHADOW_WORKSPACE_RETENTION_DAYS ?? 30)
  const cutoff = new Date(now - days * 86400000).toISOString()
  // Workspace-only installations omit these domains. A domain without its
  // accounting table, however, is an incomplete restore. Fail closed.
  const [sources] = await db.execute<{
    projects: boolean
    shopFiles: boolean
    attachments: boolean
    apps: boolean
    releases: boolean
  }>(sql`
    select to_regclass(format('%I.project_channel_reads',current_schema())) is not null as projects,
      to_regclass(format('%I.shop_files',current_schema())) is not null as "shopFiles",
      to_regclass(format('%I.project_attachment_objects',current_schema())) is not null as attachments,
      to_regclass(format('%I.hosted_apps',current_schema())) is not null as apps,
      to_regclass(format('%I.hosted_app_objects',current_schema())) is not null as releases`)
  if (!sources || (sources.projects && !sources.attachments) || (sources.apps && !sources.releases))
    throw Error('Missing object reference accounting')
  const extra: { table: string; trigger: string }[] = []
  if (sources.shopFiles) extra.push({ table: 'shop_files', trigger: 'shop_file_accounting' })
  if (sources.attachments)
    extra.push({ table: 'project_attachment_objects', trigger: 'project_attachment_accounting' })
  if (sources.releases)
    extra.push({ table: 'hosted_app_objects', trigger: 'hosted_app_accounting' })
  const extraGuards = sql.join(
    extra.map(
      ({ table, trigger }) => sql`
      and exists (select 1 from pg_trigger where tgrelid=${table}::regclass
        and tgname=${trigger} and tgenabled in ('O','A'))
      and not exists (select 1 from ${sql.identifier(table)}
        where manifest->>'bucket' is distinct from ${bucket})`,
    ),
    sql` `,
  )
  const [guard] = await db.execute<{ safe: boolean }>(sql`
    select current_setting('session_replication_role') <> 'replica'
      ${extraGuards}
      and (select count(*) from pg_trigger where tgenabled in ('O','A') and
          ((tgrelid='sandbox_snapshots'::regclass and tgname='workspace_snapshot_accounting')
          or (tgrelid='cloud_harness_checkpoints'::regclass and tgname='workspace_checkpoint_accounting'))) = 2
      and not exists (select 1 from sandbox_snapshots where manifest is not null
        and manifest->>'bucket' is distinct from ${bucket})
      and not exists (select 1 from cloud_harness_checkpoints
        where manifest->>'bucket' is distinct from ${bucket}) as safe`)
  if (!guard?.safe) throw Error('Workspace bucket or accounting mismatch')
  const client = workspaceClient()
  const revisions = await prune(db, cutoff, dryRun)
  let objects = 0
  const grace = now - 86400000
  let owner = ''
  const pending: string[] = []
  async function flush() {
    if (!pending.length) return
    // Most keys are referenced. Discard those in batches without locking
    // writers. Recheck each deletion candidate under both locks.
    const live = await db
      .select({ hash: refs.sha256 })
      .from(refs)
      .where(and(eq(refs.userId, owner), inArray(refs.sha256, pending), gt(refs.storedRefs, 0)))
    const pinned = new Set(live.map((row) => row.hash))
    if (dryRun && revisions && pinned.size) {
      // Only count digests in this old-enough storage page. A global sample
      // could omit old objects and underestimate the following apply run.
      const freed = await db.execute<{ hash: string }>(sql`
        with ${candidates(owner, cutoff)}, doomed as (
          select manifest from snapshots union all select manifest from checkpoints
        )
        select b.sha256 as hash from doomed d cross join lateral workspace_revision_blobs(null,d.manifest) b
        join workspace_object_refs r on r.user_id=${owner} and r.sha256=b.sha256
        where ${inArray(sql`b.sha256`, [...pinned])}
        group by b.sha256,r.stored_refs having count(*)=r.stored_refs`)
      for (const row of freed) pinned.delete(row.hash)
    }
    for (const hash of pending.splice(0)) {
      const key = 'v1/' + owner + '/' + hash
      if (pinned.has(hash)) continue
      if (dryRun) objects++
      else
        await db.transaction(async (tx) => {
          if (!(await tryLockWorkspaceSweep(tx, owner))) return
          await lockOwner(tx, owner)
          const [ref] = await tx
            .select({ hash: refs.sha256 })
            .from(refs)
            .where(and(eq(refs.userId, owner), eq(refs.sha256, hash), gt(refs.storedRefs, 0)))
          if (ref) return
          // Fail closed after an incomplete restore or manual corruption of
          // the derived tables. Only otherwise-orphaned keys pay for this check.
          const needle = JSON.stringify({ entries: [{ sha256: hash }] })
          const [canonical] = await tx.execute(sql`
          select 1 from sandbox_snapshots where user_id=${owner} and manifest @> ${needle}::jsonb
          union all
          select 1 from cloud_harness_checkpoints where user_id=${owner} and manifest @> ${needle}::jsonb
          ${sql.join(
            extra.map(
              ({ table }) => sql`union all select 1 from ${sql.identifier(table)}
            where user_id=${owner} and manifest @> ${needle}::jsonb`,
            ),
            sql` `,
          )}
          limit 1`)
          if (canonical) throw Error('Workspace reference accounting mismatch')
          // The object may have been replaced since listing. A stale listing
          // cannot shorten the 24 hour grace period for a new upload.
          const current = await client.statObject(bucket!, key)
          if (!current.lastModified || current.lastModified.getTime() > grace) return
          await client.removeObject(bucket!, key)
          objects++
        })
      if (objects >= 500) break
    }
  }
  for await (const item of client.listObjectsV2(bucket, 'v1/', true)) {
    if (!item.name || !item.lastModified || item.lastModified.getTime() > grace) continue
    const match = /^v1\/([a-f0-9-]{36})\/([a-f0-9]{64})$/.exec(item.name)
    if (!match || !z.string().uuid().safeParse(match[1]).success) continue
    if (owner !== match[1] || pending.length === 200) await flush()
    if (objects >= 500) break
    owner = match[1]!
    pending.push(match[2]!)
  }
  await flush()
  return { revisions, objects }
}
