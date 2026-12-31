import { expect, it } from 'vitest'
import {
  applyPaths,
  carryFileTree,
  PathConflict,
  type PathRequest,
  pathRequest,
} from '../src/lib/workspace-paths'

const photo = { name: '相册/2026/封面.webp', bytes: 250123, sha256: 'f'.repeat(64), binary: true }
const root = {
  entries: [photo, { ...photo, name: '其他/封面.webp' }],
  fileTree: { folders: ['相册/2026/未整理'], trash: [] },
}
const source = structuredClone(root)
const update = (change: PathRequest['change']) =>
  applyPaths(root, pathRequest.parse({ revision: 2, change }))

it('moves and copies a directory including empty leaves without changing object references', () => {
  const next = update({ action: 'move', entries: [{ path: '相册', target: '工作区/摄影' }] })
  expect(next.entries).toContainEqual({ ...photo, name: '工作区/摄影/2026/封面.webp' })
  expect(next.fileTree.folders).toEqual(['工作区/摄影/2026/未整理'])
  const copied = update({ action: 'copy', entries: [{ path: '相册/2026', target: '归档' }] })
  expect(copied.entries).toHaveLength(3)
  expect(copied.entries).toContainEqual({ ...photo, name: '归档/封面.webp' })
  expect(copied.fileTree.folders).toEqual(['归档/未整理', '相册/2026/未整理'])
  expect(root).toEqual(source)
})

it('validates the whole plan before changing the source and rejects ambiguous roots and destinations', () => {
  for (const entries of [
    [
      { path: '其他', target: '新建' },
      { path: '相册', target: '不存在/二' },
      { path: '不存在', target: '新目标' },
    ],
    [{ path: '其他', target: '相册' }],
    [{ path: '相册', target: '相册/影集' }],
    [
      { path: '相册', target: '我的' },
      { path: photo.name, target: '另存' },
    ],
    [
      { path: '相册', target: '新建' },
      { path: '其他', target: '新建/冲突' },
    ],
    [{ path: '其他', target: photo.name + '/无效' }],
    [{ path: '相册', target: 'a/'.repeat(31) + 'b' }],
  ]) {
    expect(() => update({ action: 'move', entries })).toThrow(PathConflict)
    expect(root).toEqual(source)
  }
  for (const path of [
    'a/..',
    'a/../escape',
    '/work/a',
    'a//file',
    '.',
    'C:\\user',
    'a/ '.repeat(40),
  ]) {
    expect(pathRequest.safeParse({ revision: 2, change: { action: 'mkdir', path } }).success).toBe(
      false,
    )
  }
})

it('restores only a matching historical snapshot and never merges into an occupied destination', () => {
  const trashed = update({ action: 'trash', paths: ['相册'] })
  const [record] = trashed.fileTree.trash
  expect(record).toMatchObject({ path: '相册', folder: true, from: 2 })
  expect(trashed.entries).toEqual([root.entries[1]])
  const restore = { revision: 3, change: { action: 'restore', ids: [record.id] } } as const
  const request = pathRequest.parse(restore)
  const archive = new Map([[2, root]])
  expect(() => applyPaths(trashed, request)).toThrow('missing')
  expect(() => applyPaths(trashed, { ...request, revision: 2 }, archive)).toThrow('missing')
  const taken = applyPaths(trashed, { revision: 3, change: { action: 'mkdir', path: '相册' } })
  expect(() => applyPaths(taken, { ...request, revision: 4 }, archive)).toThrow('exists')
  const restored = applyPaths(trashed, request, archive)
  expect(restored.entries).toContainEqual(photo)
  expect(restored.fileTree).toEqual(root.fileTree)
  expect(() => applyPaths(restored, { ...request, revision: 4 }, archive)).toThrow('missing')
  const cleared = applyPaths(trashed, {
    revision: 3,
    change: { action: 'clear', ids: [record.id] },
  })
  expect(cleared.fileTree.trash).toEqual([])
  expect(cleared.entries).toEqual(trashed.entries)
  expect(root).toEqual(source)
})

it('carries empty folders and trash through ordinary file edits and clears materialized markers', () => {
  const trash = update({ action: 'trash', paths: ['其他'] }).fileTree.trash
  const tree = { folders: ['empty', 'full', 'replacement/child'], trash }
  expect(carryFileTree(tree, [{ name: 'full/file' }, { name: 'replacement' }])).toEqual({
    folders: ['empty'],
    trash,
  })
  expect(tree.folders).toHaveLength(3)
})

it('renames a thousand files together and rejects anything exceeding the entry budget', () => {
  const entries = Array.from({ length: 1000 }, (_, i) => ({ ...photo, name: '图/' + i + '.webp' }))
  const change = pathRequest.parse({
    revision: 1,
    change: {
      action: 'move',
      entries: entries.map((row) => ({ path: row.name, target: '收纳/' + row.name })),
    },
  })
  const result = applyPaths({ entries }, change)
  expect(result.entries).toHaveLength(1000)
  expect(result.entries.at(-1)).toEqual({ ...photo, name: '收纳/图/999.webp' })
  expect(result.fileTree.folders).toEqual(['图'])
  expect(() =>
    applyPaths(result, {
      revision: 2,
      change: { action: 'copy', entries: [{ path: '收纳', target: '重复' }] },
    }),
  ).toThrow('limit')
})
