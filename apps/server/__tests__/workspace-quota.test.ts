import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { maxTransfer } from '../src/lib/workspace-limits'
import { WorkspaceStorageError } from '../src/lib/workspace-objects'
import { workspaceMaintenanceOptions } from '../src/modules/storage/services/workspace-maintenance.service'
import { admits, preflight } from '../src/modules/storage/services/workspace-quota.service'

const statObject = vi.hoisted(() => vi.fn())
vi.mock('../src/lib/workspace-objects', async (original) => ({
  ...(await original<typeof import('../src/lib/workspace-objects')>()),
  workspaceClient: () => ({ statObject }),
}))
const user = randomUUID()
const bucket = 'private-test'
const entry = (i: number) => ({
  name: 'file-' + i,
  sha256: i.toString(16).padStart(64, '0'),
  bytes: 1,
})
const storage = (entries: ReturnType<typeof entry>[]) => ({
  manifest: { version: 1 as const, bucket, entries },
  files: null,
})
const txFor = (entries: ReturnType<typeof entry>[]) =>
  ({
    execute: vi.fn(async () => [
      {
        used: '0',
        added: String(entries.length),
        fresh: entries.length,
        inconsistent: false,
        unpinned: entries.map((e) => e.sha256),
      },
    ]),
  }) as unknown as Parameters<typeof preflight>[0]
beforeEach(() => {
  vi.stubEnv('SHADOW_WORKSPACE_BUCKET', bucket)
  vi.stubEnv('SHADOW_WORKSPACE_QUOTA_BYTES', String(maxTransfer))
  statObject.mockReset()
})
afterEach(() => vi.unstubAllEnvs())

it('validates a batch with at most eight HEADs in flight and no repeated HEAD after locking', async () => {
  const entries = Array.from({ length: 33 }, (_, i) => entry(i))
  const row = storage([...entries, { ...entry(1), name: 'duplicate' }])
  const tx = txFor(entries)
  let active = 0
  let peak = 0
  statObject.mockImplementation(async () => {
    peak = Math.max(peak, ++active)
    await Promise.resolve()
    active--
    return { size: 1 }
  })
  const checked = await preflight(tx, user, row)
  expect(checked).toBeDefined()
  expect(await admits(tx, user, row, 'sandbox', checked)).toBe(true)
  expect(peak).toBe(8)
  expect(statObject).toHaveBeenCalledTimes(33)
  // A stale result from a different transaction cannot bypass verification.
  statObject.mockResolvedValue({ size: 2 })
  await expect(admits(txFor(entries), user, row, 'sandbox', checked)).rejects.toBeInstanceOf(
    WorkspaceStorageError,
  )
})

it('fails closed before storage I/O on transfer, quota, manifest or digest inconsistencies', async () => {
  const tx = txFor([entry(1), entry(2)])
  const same = { ...entry(1), name: 'duplicate' }
  expect(
    await preflight(
      tx,
      user,
      storage([
        { ...entry(1), bytes: maxTransfer },
        { ...same, bytes: maxTransfer },
      ]),
    ),
  ).toBeUndefined()
  expect(await preflight(tx, user, storage([{ ...entry(1), name: '../escape' }]))).toBeUndefined()
  await expect(
    preflight(tx, user, storage([entry(1), { ...same, bytes: 2 }])),
  ).rejects.toBeInstanceOf(WorkspaceStorageError)
  vi.stubEnv('SHADOW_WORKSPACE_QUOTA_BYTES', '1')
  expect(await preflight(tx, user, storage([entry(1), entry(2)]))).toBeUndefined()
  expect(statObject).not.toHaveBeenCalled()
})

it('requires explicit independent GC configuration and a dedicated confirmed bucket to delete', () => {
  vi.stubEnv('SHADOW_WORKSPACE_GC', 'false')
  vi.stubEnv('SHADOW_WORKSPACE_MAINTENANCE', undefined)
  expect(workspaceMaintenanceOptions()).toBeUndefined()
  vi.stubEnv('SHADOW_WORKSPACE_MAINTENANCE', 'dry-run')
  expect(workspaceMaintenanceOptions()).toEqual({ mode: 'dry-run', bucket })
  vi.stubEnv('SHADOW_WORKSPACE_MAINTENANCE', 'apply')
  vi.stubEnv('SHADOW_WORKSPACE_GC_BUCKET', 'wrong')
  expect(() => workspaceMaintenanceOptions()).toThrow()
  vi.stubEnv('SHADOW_WORKSPACE_GC_BUCKET', bucket)
  expect(workspaceMaintenanceOptions()).toEqual({ mode: 'apply', bucket })
  vi.stubEnv('SHADOW_CREATIVE_BUCKET', bucket)
  expect(() => workspaceMaintenanceOptions()).toThrow()
  vi.stubEnv('SHADOW_CREATIVE_BUCKET', 'other')
  vi.stubEnv('SHADOW_WORKSPACE_GC', 'true')
  expect(() => workspaceMaintenanceOptions()).toThrow()
})
