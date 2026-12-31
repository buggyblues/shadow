import { and, desc, eq } from 'drizzle-orm'
import type { Database } from '../../../db'
import { sandboxSnapshots as snapshots } from '../../../db/schema'
import { type ExecutionResult, mergeFiles, type WorkspaceRef } from '../../../lib/sandbox-contract'
import {
  decodeSnapshot,
  encodeSnapshot,
  WorkspaceStorageError,
  workspaceBucket,
} from '../../../lib/workspace-objects'
import { carryFileTree, PathConflict } from '../../../lib/workspace-paths'

import { admits, lockOwner, preflight, type WorkspaceTransaction } from './workspace-quota.service'

type Store = Pick<Database, 'select' | 'insert'>
export async function snapshotRow(
  db: Store,
  userId: string,
  workspaceId: string,
  revision?: number,
) {
  const [snapshot] = await db
    .select()
    .from(snapshots)
    .where(
      and(
        eq(snapshots.userId, userId),
        eq(snapshots.workspaceId, workspaceId),
        revision === undefined ? undefined : eq(snapshots.revision, revision),
      ),
    )
    .orderBy(desc(snapshots.revision))
    .limit(1)
  return snapshot
}

export async function readSnapshot(
  db: Store,
  userId: string,
  workspaceId: string,
  revision?: number,
) {
  const row = await snapshotRow(db, userId, workspaceId, revision)
  if (!row) return
  const { manifest, files, ...meta } = row
  if (manifest)
    return {
      ...meta,
      files: await decodeSnapshot(userId, manifest),
      objects: manifest.entries.filter((e) => e.binary),
    }
  if (!files) throw new WorkspaceStorageError()
  return { ...meta, files, objects: [] }
}

// Revisions are contiguous and immutable. A competing writer from the same
// base can only insert the same next primary key, never replace newer files.
export async function prepareSnapshot(
  db: Store,
  userId: string,
  ref: Pick<WorkspaceRef, 'workspaceId' | 'revision'>,
  changes: ExecutionResult['files'],
  replace = false,
) {
  try {
    const base = await snapshotRow(db, userId, ref.workspaceId, ref.revision)
    if (!base) return 'missing' as const
    let storage: Awaited<ReturnType<typeof encodeSnapshot>>
    if (base.manifest && !replace) {
      if (base.manifest.bucket !== workspaceBucket()) throw new WorkspaceStorageError()
      storage = await encodeSnapshot(userId, changes, true)
      if (!storage.manifest) throw new WorkspaceStorageError()
      const entries = new Map(base.manifest.entries.map((e) => [e.name, e]))
      for (const e of storage.manifest.entries) entries.set(e.name, e)
      let count = 0
      let bytes = 0
      storage.manifest.entries = Array.from(entries.values(), (e) => {
        if (e.binary || count >= 8 || bytes + e.bytes > 32768)
          return { ...e, binary: true as const }
        count++
        bytes += e.bytes
        return e
      })
    } else {
      if (base.manifest) await decodeSnapshot(userId, base.manifest)
      if (changes.some((f) => 'encoding' in f)) {
        if (!workspaceBucket()) return 'limit' as const
        const converted = await encodeSnapshot(userId, base.files ?? [], true)
        storage = await encodeSnapshot(userId, changes, true)
        if (storage.manifest)
          storage.manifest.entries.push(
            ...(converted.manifest?.entries ?? [])
              .filter((e) => !changes.some((c) => c.name === e.name))
              .map((e) => ({ ...e, binary: true as const })),
          )
      } else {
        const merged = mergeFiles(replace ? [] : (base.files ?? []), changes)
        if (!merged.success) return 'limit' as const
        storage = await encodeSnapshot(userId, merged.data)
      }
    }
    return {
      userId,
      workspaceId: base.workspaceId,
      name: base.name,
      revision: base.revision + 1,
      fileTree: carryFileTree(base.fileTree, storage.manifest?.entries ?? storage.files ?? []),
      ...storage,
    }
  } catch (error) {
    if (error instanceof PathConflict) return 'limit' as const
    if (error instanceof WorkspaceStorageError) return 'storage_error' as const
    throw error
  }
}

export async function publishSnapshot(
  db: WorkspaceTransaction,
  prepared: Awaited<ReturnType<typeof prepareSnapshot>>,
) {
  if (typeof prepared === 'string') return prepared
  try {
    const verified = await preflight(db, prepared.userId, prepared)
    await lockOwner(db, prepared.userId)
    const head = await snapshotRow(db, prepared.userId, prepared.workspaceId)
    if (head?.revision !== prepared.revision - 1) return 'conflict' as const
    if (!verified || !(await admits(db, prepared.userId, prepared, 'sandbox', verified)))
      return 'limit' as const
  } catch (err) {
    if (err instanceof WorkspaceStorageError) return 'storage_error' as const
    throw err
  }
  const [row] = await db
    .insert(snapshots)
    .values(prepared)
    .onConflictDoNothing()
    .returning({ revision: snapshots.revision })
  return row ? ('saved' as const) : ('conflict' as const)
}
