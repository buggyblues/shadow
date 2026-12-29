import { randomBytes, randomUUID } from 'node:crypto'
import { chmod, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import {
  driveArgs,
  driveKey,
  driveTag,
  privateDir,
  unwrapDrive,
  wrapDrive,
} from '../src/lib/computer-drive'
import { computerEgress, egressArgs } from '../src/lib/computer-egress'
import { computerAction } from '../src/lib/computer-runtime'
import { matchDrive } from '../src/modules/compute/services/computer-drive.service'
import { fitsDrive } from '../src/modules/compute/services/computer-drive-plan'

const d = {
  computer: randomUUID(),
  user: randomUUID(),
  workspace: randomUUID(),
  disk: randomUUID(),
  daemon: 'linux-node-1',
  mib: 4096,
  files: 400000,
}
const owner = { id: d.computer, userId: d.user, workspaceId: d.workspace }

it('authenticates the disk key against every ownership and placement dimension', () => {
  const root = randomBytes(32),
    dek = randomBytes(32)
  const sealed = wrapDrive(root, d, dek)
  expect(unwrapDrive(root, d, sealed)).toEqual(dek)
  expect(wrapDrive(root, d, dek)).not.toEqual(sealed)
  expect(() => unwrapDrive(randomBytes(32), d, sealed)).toThrow()
  for (const key of ['user', 'computer', 'workspace', 'disk', 'daemon', 'mib', 'files'] as const) {
    const x = typeof d[key] === 'string' ? randomUUID() : Number(d[key]) + 1
    expect(() => unwrapDrive(root, { ...d, [key]: x }, sealed)).toThrow()
  }
  for (const pos of [0, 14, 59]) {
    const changed = Buffer.from(sealed, 'base64')
    changed[pos] = changed[pos]! ^ 1
    expect(() => unwrapDrive(root, d, changed.toString('base64'))).toThrow()
  }
  expect(() => driveTag({ ...d, disk: '../../bad' })).toThrow()
})

it('distinguishes legacy workstations from a missing, foreign or replaced drive', () => {
  const row = { ...d, required: d.disk, wrapped: 'wrapped', checkpoint: 4 }
  expect(matchDrive(row, owner, d.daemon)?.checkpoint).toBe(4)
  expect(matchDrive({ ...row, disk: null, required: null }, owner, d.daemon)).toBeUndefined()
  for (const value of [
    undefined,
    { ...row, required: null },
    { ...row, disk: null },
    { ...row, required: randomUUID() },
    { ...row, wrapped: null },
    { ...row, checkpoint: -1 },
    { ...row, user: randomUUID() },
  ]) {
    expect(() => matchDrive(value, owner, d.daemon)).toThrow()
  }
  expect(() => matchDrive(row, owner, 'elsewhere')).toThrow()
  expect(() => matchDrive(row, { ...owner, workspaceId: randomUUID() }, d.daemon)).toThrow()
})

it('reserves database and WAL headroom in addition to advertised logical storage', () => {
  const reserve = 12644 // ceil(4096 * 3.04) + 192
  expect(fitsDrive({ budget: reserve, freeMiB: reserve + 512 }, d, 0)).toBe(true)
  expect(fitsDrive({ budget: reserve, freeMiB: reserve + 511 }, d, 0)).toBe(false)
  expect(fitsDrive({ budget: reserve - 1, freeMiB: 16000 }, d, 0)).toBe(false)
  expect(fitsDrive({ budget: 32000, freeMiB: 16000 }, d, reserve)).toBe(false)
  expect(fitsDrive({ budget: 32000, freeMiB: 32000 }, d, reserve)).toBe(true)
  expect(fitsDrive({ budget: 32000, freeMiB: 32000 }, d, -1)).toBe(false)
})

it('never exposes a backing directory, FUSE device, root uid or extra scratch mount', () => {
  const args = driveArgs(1002, 1002, '/node/lease-1/export')
  expect(args).toEqual([
    '--mount',
    'type=bind,source=/node/lease-1/export,target=/mnt/ninoid,readonly,bind-recursive=writable,bind-propagation=rprivate',
    '--env',
    'NINOID_DRIVE=1',
  ])
  expect(() => driveArgs(0, 0, '/node/export')).toThrow()
  expect(() => driveArgs(1002, 1002, '/node,rw/export')).toThrow()
  const policy = computerEgress(
    owner,
    JSON.stringify({
      [owner.id]: {
        userId: owner.userId,
        mode: 'public-https',
        bytes: 536870912,
        denyCidrs: ['192.0.2.0/24'],
      },
    }),
  )
  expect(egressArgs(policy)).toContain('--tmpfs')
  expect(egressArgs(policy, true)).not.toContain('--tmpfs')
  expect(egressArgs(undefined, true)).toEqual([])
})

it('requires a dedicated owner-only key, excludes indirect directories and clears key buffers', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'test-drive-')))
  const path = join(dir, 'key')
  try {
    await chmod(dir, 0o700)
    await privateDir(dir)
    await writeFile(path, randomBytes(32), { mode: 0o600 })
    vi.stubEnv('SHADOW_DRIVE_KEY_FILE', path)
    const copy = await driveKey((root) => root)
    expect(copy).toEqual(Buffer.alloc(32))
    await chmod(path, 0o644)
    await expect(driveKey(() => null)).rejects.toThrow()
    await chmod(path, 0o600)
    vi.stubEnv('SHADOW_PRIVATE_HOME_KEY_FILE', path)
    await expect(driveKey(() => null)).rejects.toThrow()
    await symlink(path, join(dir, 'alias'))
    await expect(privateDir(join(dir, 'alias'))).rejects.toThrow()
    await chmod(dir, 0o755)
    await expect(privateDir(dir)).rejects.toThrow()
  } finally {
    vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  }
})

it('requires an explicit true flag to include a drive and rejects it on unrelated commands', () => {
  const cmd = { generation: 4, action: 'destroy', deleteDrive: true }
  expect(computerAction.parse(cmd)).toEqual(cmd)
  for (const deleteDrive of [false, 1, 'true'])
    expect(computerAction.safeParse({ ...cmd, deleteDrive }).success).toBe(false)
  expect(computerAction.safeParse({ ...cmd, action: 'stop' }).success).toBe(false)
})
