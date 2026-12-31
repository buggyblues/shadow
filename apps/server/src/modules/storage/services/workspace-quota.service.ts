import { createHash } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import { type sandboxSnapshots as snapshots, workspaceUsage } from '../../../db/schema'
import { maxTransfer, quotaBytes } from '../../../lib/workspace-limits'
import {
  checkpointManifest,
  manifestSchema,
  objectKey,
  WorkspaceStorageError,
  workspaceBucket,
  workspaceClient,
} from '../../../lib/workspace-objects'

type Store = Pick<Database, 'execute' | 'select'>
export type WorkspaceTransaction = Parameters<Parameters<Database['transaction']>[0]>[0]
type Contents = Pick<typeof snapshots.$inferSelect, 'files' | 'manifest'>
type Kind = 'sandbox' | 'checkpoint'
export async function lockOwner(db: Store, userId: string) {
  await db.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${'sandbox-files:' + userId.toLowerCase()},0))`,
  )
}

// Readers of the object store can prepare concurrently. Only physical GC
// needs the exclusive side of this barrier, always before the owner lock.
export async function tryLockWorkspaceSweep(tx: WorkspaceTransaction, userId: string) {
  const [row] = await tx.execute<{ acquired: boolean }>(
    sql`select pg_try_advisory_xact_lock(hashtextextended(${'sandbox-sweep:' + userId.toLowerCase()},0)) as acquired`,
  )
  return row?.acquired === true
}

export async function usage(db: Store, userId: string) {
  const [row] = await db.select().from(workspaceUsage).where(eq(workspaceUsage.userId, userId))
  return {
    bytes: row?.bytes ?? 0,
    objects: row?.objects ?? 0,
    versions: row?.versions ?? 0,
    quota: quotaBytes(),
  }
}

// The transfer limit counts every path. Storage is charged once per digest
// across all retained revisions and all Harness roots for the same owner.
function contents(row: Contents, kind: Kind) {
  if (row.manifest) {
    const schema = kind === 'checkpoint' ? checkpointManifest : manifestSchema
    if (!schema.safeParse(row.manifest).success) return
    if (!row.manifest.bucket || row.manifest.bucket !== workspaceBucket())
      throw new WorkspaceStorageError()
  }
  const refs = new Map<string, number>()
  const entries =
    row.manifest?.entries ??
    (row.files ?? []).map(({ content }) => ({
      sha256: createHash('sha256').update(content).digest('hex'),
      bytes: Buffer.byteLength(content),
    }))
  let total = 0
  for (const { sha256, bytes } of entries) {
    if ((total += bytes) > maxTransfer) return
    if (refs.has(sha256) && refs.get(sha256) !== bytes) throw new WorkspaceStorageError()
    refs.set(sha256, bytes)
  }
  return refs
}

// Do one indexed lookup per candidate digest, never return the owner's
// historical set to the API. An inline reference saves quota but is not proof
// of the existence of an object in RustFS.
async function inspect(db: Store, userId: string, refs: Map<string, number>) {
  if (!refs.size) return []
  const [delta] = await db.execute<{
    used: string
    added: string
    fresh: number
    inconsistent: boolean
    unpinned: string[]
  }>(sql`
    with requested as (
      select key as hash, value::bigint as bytes
      from jsonb_each_text(${JSON.stringify(Object.fromEntries(refs))}::jsonb)
    )
    select coalesce((select bytes from workspace_usage where user_id=${userId}),0) as used,
      coalesce(sum(q.bytes) filter (where r.sha256 is null),0) as added,
      count(*) filter (where r.sha256 is null)::int as fresh,
      bool_or(r.bytes <> q.bytes) as inconsistent,
      coalesce(json_agg(q.hash) filter (where coalesce(r.stored_refs,0)=0),'[]') as unpinned
    from requested q left join workspace_object_refs r
      on r.user_id=${userId} and r.sha256=q.hash
  `)
  if (!delta || delta.inconsistent) throw new WorkspaceStorageError()
  if (delta.fresh && Number(delta.used) + Number(delta.added) > quotaBytes()) return
  return delta.unpinned
}

async function verify(userId: string, bucket: string, hashes: string[], refs: Map<string, number>) {
  if (!hashes.length) return
  const client = workspaceClient()
  let next = 0
  let failed = false
  async function worker() {
    while (!failed && next < hashes.length) {
      const hash = hashes[next++]!
      try {
        const stat = await client.statObject(bucket, objectKey(userId, hash))
        if (stat.size !== refs.get(hash)) failed = true
      } catch {
        failed = true
      }
    }
  }
  // A single slow backend cannot hold a transaction indefinitely. Any
  // outstanding HEADs at timeout are read-only and launch no further work.
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.all(Array.from({ length: Math.min(8, hashes.length) }, worker)),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          failed = true
          resolve()
        }, 30000)
      }),
    ])
    if (failed) throw new WorkspaceStorageError()
  } finally {
    clearTimeout(timer)
  }
}

export type VerifiedObjects = {
  tx: WorkspaceTransaction
  userId: string
  refs: ReadonlyMap<string, number>
}

// The shared sweep lock lasts until commit or rollback. Never acquire it
// after lockOwner. The result is valid only within this transaction and for
// the exact digest and size, even when a checkpoint merges into a workspace.
export async function preflight(
  tx: WorkspaceTransaction,
  userId: string,
  row: Contents,
  kind: Kind = 'sandbox',
  upload?: { sha256: string; store: () => Promise<void> },
): Promise<VerifiedObjects | undefined> {
  const refs = contents(row, kind)
  if (!refs) return
  if (!row.manifest || !refs.size) return { tx, userId, refs: new Map() }
  await tx.execute(
    sql`select pg_advisory_xact_lock_shared(hashtextextended(${'sandbox-sweep:' + userId.toLowerCase()},0))`,
  )
  const hashes = await inspect(tx, userId, refs)
  if (!hashes) return
  // storeUpload already reads through EOF and verifies the content digest.
  if (upload) await upload.store()
  await verify(
    userId,
    row.manifest.bucket,
    hashes.filter((hash) => hash !== upload?.sha256),
    refs,
  )
  return { tx, userId, refs }
}

// Always recheck the quota under the owner lock, even after a successful
// preflight. A concurrent publisher can consume the remaining space.
export async function admits(
  db: Store,
  userId: string,
  row: Contents,
  kind: Kind = 'sandbox',
  verified?: VerifiedObjects,
) {
  const refs = contents(row, kind)
  if (!refs) return false
  const hashes = await inspect(db, userId, refs)
  if (!hashes) return false
  if (row.manifest) {
    const checked = verified?.tx === db && verified.userId === userId ? verified.refs : undefined
    await verify(
      userId,
      row.manifest.bucket,
      hashes.filter((hash) => checked?.get(hash) !== refs.get(hash)),
      refs,
    )
  }
  return true
}
