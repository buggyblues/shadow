import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { revision } from './sandbox-contract'
import { maxPaths, validTree, workspacePath } from './workspace-limits'

const paths = z.array(workspacePath).min(1).max(maxPaths)
const ids = z.array(z.string().uuid()).min(1).max(maxPaths)
const transfers = z
  .array(z.object({ path: workspacePath, target: workspacePath }).strict())
  .min(1)
  .max(maxPaths)
export const pathRequest = z
  .object({
    revision,
    change: z.discriminatedUnion('action', [
      z.object({ action: z.literal('mkdir'), path: workspacePath }).strict(),
      z.object({ action: z.literal('copy'), entries: transfers }).strict(),
      z.object({ action: z.literal('move'), entries: transfers }).strict(),
      z.object({ action: z.literal('trash'), paths }).strict(),
      z.object({ action: z.literal('restore'), ids }).strict(),
      z.object({ action: z.literal('clear'), ids }).strict(),
    ]),
  })
  .strict()

export type PathRequest = z.infer<typeof pathRequest>
type RemovedPath = { id: string; path: string; folder: boolean; from: number; deletedAt: string }
export type FileTree = { folders: string[]; trash: RemovedPath[] }
type Entry = { name: string }
export type TreeSource<T extends Entry> = { entries: T[]; fileTree?: FileTree | null }
export class PathConflict extends Error {
  constructor(readonly reason: 'conflict' | 'limit' | 'missing' | 'invalid_tree' | 'exists') {
    super(reason)
  }
}
function parents(name: string) {
  const result: string[] = []
  for (let slash = name.indexOf('/'); slash > 0; slash = name.indexOf('/', slash + 1))
    result.push(name.slice(0, slash))
  return result
}
function directories<T extends Entry>({ entries, fileTree }: TreeSource<T>) {
  const result = new Set(fileTree?.folders)
  for (const { name } of entries) for (const parent of parents(name)) result.add(parent)
  for (const dir of fileTree?.folders ?? []) for (const parent of parents(dir)) result.add(parent)
  return result
}
function covers(name: string, root: string) {
  return name === root || name.startsWith(root + '/')
}
function disjoint(names: string[]) {
  const all = new Set(names)
  if (all.size !== names.length || names.some((name) => parents(name).some((p) => all.has(p))))
    throw new PathConflict('invalid_tree')
  return all
}
function pack(entries: Entry[], dirs: Set<string>, trash: RemovedPath[]) {
  // Inferred directories never count as marker files or enter an execution snapshot.
  for (const row of entries) for (const p of parents(row.name)) dirs.delete(p)
  for (const dir of dirs) for (const p of parents(dir)) dirs.delete(p)
  const folders = [...dirs].sort()
  if (entries.length + folders.length > maxPaths || trash.length > maxPaths)
    throw new PathConflict('limit')
  if (!validTree([...entries, ...folders.map((name) => ({ name }))]))
    throw new PathConflict('invalid_tree')
  const index = { folders, trash }
  if (Buffer.byteLength(JSON.stringify(index)) > 900 * 1024) throw new PathConflict('limit')
  return index
}

/** Regular file writers also advance the workspace revision. Preserve its trash and
 * empty folders, removing only directories materialized as files by that writer. */
export function carryFileTree(tree: FileTree | null | undefined, entries: Entry[]) {
  if (!tree) return null
  const files = new Set(entries.map((e) => e.name))
  const dirs = tree.folders.filter(
    (name) => !files.has(name) && !parents(name).some((p) => files.has(p)),
  )
  return pack(entries, new Set(dirs), tree.trash)
}

export function applyPaths<T extends Entry>(
  base: TreeSource<T>,
  request: PathRequest,
  saved: ReadonlyMap<number, TreeSource<T>> = new Map(),
) {
  const { change, revision } = request
  const entries = new Map(base.entries.map((row) => [row.name, row]))
  const dirs = directories(base)
  let trash = [...(base.fileTree?.trash ?? [])]
  function available(path: string) {
    if (entries.has(path) || dirs.has(path)) throw new PathConflict('exists')
    if (parents(path).some((p) => entries.has(p))) throw new PathConflict('invalid_tree')
  }
  const exists = (path: string) => entries.has(path) || dirs.has(path)
  function take(path: string) {
    for (const name of entries.keys()) if (covers(name, path)) entries.delete(name)
    for (const dir of dirs) if (covers(dir, path)) dirs.delete(dir)
  }
  function paste(source: TreeSource<T>, sourceDirs: Set<string>, path: string, target: string) {
    available(target)
    let found = false
    for (const item of source.entries) {
      if (!covers(item.name, path)) continue
      found = true
      const name = target + item.name.slice(path.length)
      entries.set(name, { ...item, name })
    }
    for (const name of sourceDirs) {
      if (!covers(name, path)) continue
      found = true
      dirs.add(target + name.slice(path.length))
    }
    if (!found) throw new PathConflict('missing')
  }
  switch (change.action) {
    case 'mkdir':
      available(change.path)
      dirs.add(change.path)
      break
    case 'copy':
    case 'move': {
      const sourceDirs = new Set(dirs)
      const roots = disjoint(change.entries.map((e) => e.path))
      disjoint(change.entries.map((e) => e.target))
      for (const { path, target } of change.entries) {
        if (!exists(path)) throw new PathConflict('missing')
        if (roots.has(target) || parents(target).some((p) => roots.has(p)))
          throw new PathConflict('invalid_tree')
        available(target)
      }
      // Never overwrite a destination, even if it is a source in this batch.
      for (const { path, target } of change.entries) {
        if (change.action === 'move') take(path)
        paste(base, sourceDirs, path, target)
      }
      break
    }
    case 'trash': {
      const when = new Date().toISOString()
      for (const path of disjoint(change.paths)) {
        if (!exists(path)) throw new PathConflict('missing')
        trash.push({
          id: randomUUID(),
          path,
          folder: dirs.has(path),
          from: revision,
          deletedAt: when,
        })
        take(path)
      }
      break
    }
    case 'restore':
    case 'clear': {
      const chosen = new Set(change.ids)
      const records = trash.filter((e) => chosen.has(e.id))
      if (chosen.size !== change.ids.length || records.length !== chosen.size)
        throw new PathConflict('missing')
      if (change.action === 'restore') {
        disjoint(records.map((r) => r.path))
        const cache = new Map<number, Set<string>>()
        for (const { path, from } of records) {
          const original = saved.get(from)
          if (!original || from >= revision) throw new PathConflict('missing')
          const folders = cache.get(from) ?? directories(original)
          cache.set(from, folders)
          paste(original, folders, path, path)
          if (entries.size > maxPaths) throw new PathConflict('limit')
        }
      }
      trash = trash.filter((e) => !chosen.has(e.id))
      break
    }
  }
  const result = [...entries.values()]
  return { entries: result, fileTree: pack(result, dirs, trash) }
}
