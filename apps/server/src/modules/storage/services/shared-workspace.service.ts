import { randomUUID } from 'node:crypto'
import type { Database } from '../../../db'
import { sandboxSnapshots } from '../../../db/schema'
import { maxTransfer, validTree } from '../../../lib/workspace-limits'
import { encodeSnapshot, workspaceBucket } from '../../../lib/workspace-objects'
import { carryFileTree } from '../../../lib/workspace-paths'
import type { Entry } from '../../../lib/workspace-transfer'
import { snapshotRow } from './sandbox-workspace.service'
import { admits, type VerifiedObjects } from './workspace-quota.service'

type Store = Pick<Database, 'select' | 'execute' | 'insert'>
export async function tree(row: typeof sandboxSnapshots.$inferSelect) {
  const manifest =
    row.manifest ?? (await encodeSnapshot(row.userId, row.files ?? [], true)).manifest
  if (!manifest || manifest.bucket !== workspaceBucket()) throw Error('Workspace bucket mismatch')
  return manifest.entries
}

// Apply only changes made since this writer's base, never stale unchanged files.
// Conflicting edits are retained as separate files. A concurrent edit wins over a deletion.
export function mergeTree(base: Entry[], local: Entry[], remote: Entry[]) {
  const byName = (entries: Entry[]) => new Map(entries.map((e) => [e.name, e]))
  const before = byName(base),
    after = byName(local),
    result = byName(remote)
  const conflicts: string[] = []
  let changed = false
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(name),
      next = after.get(name),
      current = result.get(name)
    if (old?.sha256 === next?.sha256 || current?.sha256 === next?.sha256) continue
    if (old?.sha256 !== current?.sha256) {
      conflicts.push(name)
      if (next) {
        const copy = 'conflict-' + randomUUID()
        result.set(copy, { ...next, name: copy })
        changed = true
      }
      continue
    }
    if (next) result.set(name, next)
    else result.delete(name)
    changed = true
  }
  const entries = [...result.values()]
  if (!validTree(entries) || entries.reduce((n, e) => n + e.bytes, 0) > maxTransfer)
    throw Error('Invalid merged workspace')
  const reload =
    local.length !== entries.length || entries.some((e) => after.get(e.name)?.sha256 !== e.sha256)
  return { entries, changed, conflicts, reload }
}

// The caller holds the same owner lock as sandbox writeback, checkpointing and GC.
export async function commitTree(
  tx: Store,
  userId: string,
  workspaceId: string,
  base: Entry[],
  local: Entry[],
  verified?: VerifiedObjects,
) {
  const head = await snapshotRow(tx, userId, workspaceId)
  const bucket = workspaceBucket()
  if (!head || !bucket) throw Error('Missing shared workspace')
  const { entries, changed, conflicts, reload } = mergeTree(base, local, await tree(head))
  if (changed) {
    const storage = { manifest: { bucket, version: 1 as const, entries }, files: null }
    if (!(await admits(tx, userId, storage, 'sandbox', verified)))
      throw Error('Workspace quota exceeded')
    await tx.insert(sandboxSnapshots).values({
      userId,
      workspaceId,
      revision: head.revision + 1,
      name: head.name,
      fileTree: carryFileTree(head.fileTree, entries),
      ...storage,
    })
  }
  return { revision: head.revision + Number(changed), conflicts, reload, entries }
}
