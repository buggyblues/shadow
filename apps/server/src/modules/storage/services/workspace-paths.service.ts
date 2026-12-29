import type { Database } from '../../../db'
import { files } from '../../../lib/sandbox-contract'
import {
  encodeSnapshot,
  type WorkspaceManifest,
  WorkspaceStorageError,
  workspaceBucket,
} from '../../../lib/workspace-objects'
import { applyPaths, type PathRequest, type TreeSource } from '../../../lib/workspace-paths'
import { publishSnapshot, snapshotRow } from './sandbox-workspace.service'

type Snapshot = NonNullable<Awaited<ReturnType<typeof snapshotRow>>>
type ObjectEntry = WorkspaceManifest['entries'][number]

async function objects(row: Snapshot): Promise<TreeSource<ObjectEntry>> {
  const manifest =
    row.manifest ?? (await encodeSnapshot(row.userId, row.files ?? [], true)).manifest
  if (!manifest || manifest.bucket !== workspaceBucket()) throw new WorkspaceStorageError()
  return { entries: manifest.entries, fileTree: row.fileTree }
}

async function changeStorage(
  base: Snapshot,
  history: Map<number, Snapshot>,
  operation: PathRequest,
) {
  if (!base.manifest && [...history.values()].every((snapshot) => !snapshot.manifest)) {
    const inline = (row: Snapshot) => ({ entries: row.files ?? [], fileTree: row.fileTree })
    const changed = applyPaths(
      inline(base),
      operation,
      new Map([...history].map(([key, row]) => [key, inline(row)])),
    )
    const result = files.safeParse(changed.entries)
    if (result.success) return { files: result.data, manifest: null, fileTree: changed.fileTree }
    if (!workspaceBucket()) return
  }

  // Move and copy immutable, owner-scoped entries, never client-supplied object keys.
  const originals = new Map<number, TreeSource<ObjectEntry>>()
  for (const [number, row] of history) originals.set(number, await objects(row))
  const changed = applyPaths(await objects(base), operation, originals)
  const bucket = workspaceBucket()
  if (!bucket) throw new WorkspaceStorageError()
  let count = 0,
    bytes = 0
  const entries = changed.entries.map((entry) => {
    if (entry.binary || count === 8 || bytes + entry.bytes > 32768)
      return { ...entry, binary: true as const }
    count++
    bytes += entry.bytes
    return entry
  })
  return {
    files: null,
    manifest: { version: 1 as const, bucket, entries },
    fileTree: changed.fileTree,
  }
}

export async function changePaths(
  db: Database,
  userId: string,
  workspaceId: string,
  request: PathRequest,
) {
  const base = await snapshotRow(db, userId, workspaceId)
  if (!base) return 'missing'
  if (base.revision !== request.revision) return 'conflict'
  if (base.revision >= 2147483646) return 'limit'
  const history = new Map<number, Snapshot>()
  if (request.change.action === 'restore') {
    const chosen = new Set(request.change.ids)
    const records = (base.fileTree?.trash ?? []).filter((e) => chosen.has(e.id))
    if (records.length !== chosen.size) return 'missing'
    const sources = new Set(records.map((e) => e.from))
    // Bound memory and database reads for restores spanning many separate deletions.
    if (sources.size > 32) return 'limit'
    for (const from of sources) {
      if (from >= base.revision) return 'missing'
      const previous = await snapshotRow(db, userId, workspaceId, from)
      if (!previous) return 'missing'
      history.set(from, previous)
    }
  }
  const storage = await changeStorage(base, history, request)
  if (!storage) return 'limit'
  return db.transaction((tx) =>
    publishSnapshot(tx, {
      userId,
      workspaceId,
      name: base.name,
      revision: base.revision + 1,
      ...storage,
    }),
  )
}
