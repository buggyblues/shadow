import { and, count, eq, isNotNull, isNull, sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import { sandboxSnapshots as snapshots } from '../../../db/schema'
import {
  encodeSnapshot,
  objectKey,
  workspaceBucket,
  workspaceClient,
} from '../../../lib/workspace-objects'

import { lockOwner } from './workspace-quota.service'
// Snapshots are immutable. Compare-and-set the storage representation only
// after every object has been read back and verified.
export async function migrateWorkspaceBatch(db: Database, apply = false, limit = 100) {
  const pending = isNull(snapshots.manifest)
  const [before] = await db.select({ total: count() }).from(snapshots).where(pending)
  let migrated = 0
  if (apply) {
    const rows = await db
      .select()
      .from(snapshots)
      .where(pending)
      .orderBy(snapshots.userId, snapshots.workspaceId, snapshots.revision)
      .limit(limit)
    for (const row of rows) {
      if (!row.files) throw new Error('Missing inline files')
      const files = row.files
      const updated = await db.transaction(async (tx) => {
        await lockOwner(tx, row.userId)
        const storage = await encodeSnapshot(row.userId, files, true)
        return tx
          .update(snapshots)
          .set(storage)
          .where(
            and(
              pending,
              eq(snapshots.userId, row.userId),
              eq(snapshots.workspaceId, row.workspaceId),
              eq(snapshots.revision, row.revision),
            ),
          )
          .returning({ revision: snapshots.revision })
      })
      migrated += updated.length
    }
  }
  return { pendingBefore: before?.total ?? 0, migrated }
}

// Read-only inventory. Concurrent writes can temporarily appear unreferenced.
export async function auditWorkspaceStorage(db: Database) {
  const bucket = workspaceBucket()
  if (!bucket) throw new Error('Set SHADOW_WORKSPACE_BUCKET')
  const client = workspaceClient()
  const refs = new Map<string, number>()
  let logicalBytes = 0
  let versions = 0
  let cursor: { userId: string; workspaceId: string; revision: number } | undefined
  for (;;) {
    const rows = await db
      .select({
        userId: snapshots.userId,
        workspaceId: snapshots.workspaceId,
        revision: snapshots.revision,
        manifest: snapshots.manifest,
      })
      .from(snapshots)
      .where(
        and(
          isNotNull(snapshots.manifest),
          cursor
            ? sql`(${snapshots.userId},${snapshots.workspaceId},${snapshots.revision}) > (${cursor.userId},${cursor.workspaceId},${cursor.revision})`
            : undefined,
        ),
      )
      .orderBy(snapshots.userId, snapshots.workspaceId, snapshots.revision)
      .limit(500)
    for (const row of rows) {
      if (row.manifest?.bucket !== bucket || row.manifest.version !== 1)
        throw Error('Unexpected workspace manifest')
      versions++
      for (const entry of row.manifest.entries) {
        logicalBytes += entry.bytes
        refs.set(objectKey(row.userId, entry.sha256), entry.bytes)
      }
    }
    if (rows.length < 500) break
    cursor = rows.at(-1)
  }
  const referenced = refs.size
  let storedBytes = 0
  let unreferenced = 0
  let sizeMismatch = 0
  for await (const obj of client.listObjectsV2(bucket, 'v1/', true)) {
    if (!obj.name) continue
    storedBytes += obj.size
    if (!refs.has(obj.name)) unreferenced++
    else if (refs.get(obj.name) !== obj.size) sizeMismatch++
    refs.delete(obj.name)
  }
  return {
    versions,
    logicalBytes,
    referenced,
    storedBytes,
    missing: refs.size,
    unreferenced,
    sizeMismatch,
  }
}
