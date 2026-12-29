import { execFile, spawn } from 'node:child_process'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { chmod, lstat, mkdir, mkdtemp, realpath, rmdir, statfs } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { z } from 'zod'
import { controlKeyFile } from './workload-binding'

const exec = promisify(execFile)
const env = { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' }
const id = z.string().uuid()
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
export const binding = z
  .object({
    computer: id,
    user: id,
    workspace: id,
    disk: id,
    daemon: z.string().min(1).max(128),
    mib: z.number().int().min(16).max(65536),
    files: z.number().int().min(64).max(2000000),
  })
  .strict()
export type DriveBinding = z.infer<typeof binding>
const usage = z
  .object({
    seq: count,
    capacity: count,
    files: count,
    used: count,
    entries: count,
    physical: count,
  })
  .strict()
export type DriveUsage = z.infer<typeof usage>
export function driveTag(d: DriveBinding) {
  const b = binding.parse(d)
  return createHash('sha256')
    .update(
      JSON.stringify([
        'ninoid/drive/1',
        b.computer,
        b.user,
        b.workspace,
        b.disk,
        b.daemon,
        b.mib,
        b.files,
      ]),
    )
    .digest('hex')
}

export function wrapDrive(root: Buffer, d: DriveBinding, dek: Buffer) {
  if (dek.length !== 32) throw Error('Invalid drive key')
  const nonce = randomBytes(12)
  const box = createCipheriv('aes-256-gcm', root, nonce)
  box.setAAD(Buffer.from(driveTag(d), 'hex'))
  return Buffer.concat([nonce, box.update(dek), box.final(), box.getAuthTag()]).toString('base64')
}
export function unwrapDrive(root: Buffer, d: DriveBinding, wrapped: string) {
  const all = Buffer.from(wrapped, 'base64')
  if (all.length !== 60) throw Error('Invalid sealed drive')
  const box = createDecipheriv('aes-256-gcm', root, all.subarray(0, 12))
  box.setAAD(Buffer.from(driveTag(d), 'hex'))
  box.setAuthTag(all.subarray(44))
  const key = box.update(all.subarray(12, 44))
  try {
    box.final()
    return key
  } catch {
    key.fill(0)
    throw Error('Invalid drive identity')
  }
}

export async function driveKey<T>(run: (key: Buffer) => T): Promise<T> {
  const file = process.env.SHADOW_DRIVE_KEY_FILE
  if (
    !file ||
    file === process.env.SHADOW_PRIVATE_HOME_KEY_FILE ||
    file === process.env.SHADOW_SESSION_KEY_FILE
  )
    throw Error('Dedicated drive key required')
  const root = await controlKeyFile(file)
  try {
    return await run(root)
  } finally {
    root.fill(0)
  }
}

export async function privateDir(path: string) {
  if (
    !isAbsolute(path) ||
    path === '/' ||
    path.includes(',') ||
    path.includes('\n') ||
    (await realpath(path)) !== path
  )
    throw Error('Expected a private absolute drive path')
  const meta = await lstat(path)
  if (!meta.isDirectory() || meta.uid !== process.getuid?.() || (meta.mode & 0o7777) !== 0o700)
    throw Error('Unsafe drive path')
}
export async function driveConfig() {
  const { SHADOW_DRIVE_ROOT: root, SHADOW_DRIVE_BIN: bin, SHADOW_DRIVE_IMAGE: image } = process.env
  const uid = process.getuid?.(),
    gid = process.getgid?.()
  if (
    process.platform !== 'linux' ||
    !uid ||
    !gid ||
    !root ||
    !bin ||
    !image ||
    !/^sha256:[a-f0-9]{64}$/.test(image)
  )
    throw Error('Missing drive configuration')
  await privateDir(root)
  const executable = await lstat(bin)
  if (
    !isAbsolute(bin) ||
    bin !== (await realpath(bin)) ||
    !executable.isFile() ||
    ![0, uid].includes(executable.uid) ||
    (executable.mode & 0o6022) !== 0 ||
    !(executable.mode & 0o111)
  )
    throw Error('Unsafe drive binary')
  const budget = z.coerce
    .number()
    .int()
    .min(128)
    .max(2 ** 32)
    .parse(process.env.SHADOW_DRIVE_BUDGET_MIB)
  const stats = await statfs(root)
  return {
    uid,
    gid,
    bin,
    root,
    image,
    budget,
    freeMiB: Math.floor((stats.bavail * stats.bsize) / 1048576),
  }
}
export type DriveConfig = Awaited<ReturnType<typeof driveConfig>>

function receipt(d: DriveBinding, min: number, state: string, line: string) {
  if (line.length > 512) throw Error('Invalid drive response')
  const value = z
    .object({ state: z.literal(state), usage })
    .strict()
    .parse(JSON.parse(line))
  const a = value.usage
  if (
    a.seq < min ||
    a.capacity !== d.mib * 1048576 ||
    a.files !== d.files ||
    a.used > a.capacity ||
    a.entries < 1 ||
    a.entries > d.files
  )
    throw Error('Invalid drive counters')
  return a
}
function args(cfg: DriveConfig, d: DriveBinding, min: number) {
  const tag = driveTag(d)
  return [join(cfg.root, d.disk), tag, String(d.mib), String(d.files), String(count.parse(min))]
}
export async function offlineDrive(
  cfg: DriveConfig,
  d: DriveBinding,
  min: number,
  key: Buffer,
  task: 'init' | 'check' | 'stats' | 'backup' | 'verify-backup' | 'recover',
) {
  const params = args(cfg, d, min)
  if (task === 'backup' || task === 'recover' || task === 'verify-backup') {
    const backup = process.env.SHADOW_DRIVE_BACKUP_ROOT
    if (
      !backup ||
      backup === cfg.root ||
      backup.startsWith(cfg.root + '/') ||
      cfg.root.startsWith(backup + '/')
    )
      throw Error('Separate backup directory required')
    await privateDir(backup)
    const archive = join(backup, d.disk)
    if (task === 'backup') await mkdir(archive, { mode: 0o700, recursive: true })
    await privateDir(archive)
    if (task === 'recover') await mkdir(params[0]!, { mode: 0o700, recursive: true })
    if (task === 'verify-backup') {
      // The rehearsal can run without a live disk. No user-supplied destination.
      // Keep the node's operating margin even for a full-sized archive.
      const current = await statfs(cfg.root)
      if (current.bavail * current.bsize < (d.mib * 1.5 + 64 + 512) * 1048576)
        throw Error('Not enough space to verify the backup')
      params[0] = cfg.root
    }
    params.push(archive)
  }
  if (task === 'init') await mkdir(params[0]!, { mode: 0o700 })
  await privateDir(params[0]!)
  const result = exec(cfg.bin, [task, ...params], {
    env,
    timeout: task === 'stats' || task === 'init' ? 10000 : 1800000,
    maxBuffer: 2048,
    killSignal: 'SIGKILL',
  })
  result.child.stdin?.on('error', () => {}).end(key)
  const { stdout } = await result.catch(() => {
    throw Error('Offline drive operation failed')
  })
  return receipt(d, min, task, stdout)
}

export function driveArgs(uid: number, gid: number, exportDir: string) {
  if (
    !Number.isSafeInteger(uid) ||
    !Number.isSafeInteger(gid) ||
    uid < 1 ||
    gid < 1 ||
    !isAbsolute(exportDir) ||
    !exportDir.endsWith('/export') ||
    /[,\r\n]/.test(exportDir)
  )
    throw Error('Unsafe drive export')
  // The outer directory is empty except for its FUSE submount. The
  // read-only parent prevents a guest from writing host files on mount loss.
  return [
    '--mount',
    'type=bind,source=' +
      exportDir +
      ',target=/mnt/ninoid,readonly,bind-recursive=writable,bind-propagation=rprivate',
    '--env',
    'NINOID_DRIVE=1',
  ]
}

// Only rmdir empty directories. A disconnected, still-mounted FUSE superblock
// is never walked by the gateway and cannot grant access to a successor.
async function removeExport(base: string) {
  const exp = join(base, 'export')
  await chmod(exp, 0o700)
  await rmdir(join(exp, 'projects'))
  await rmdir(exp)
  await rmdir(base)
}

export async function mountDrive(
  cfg: DriveConfig,
  d: DriveBinding,
  min: number,
  key: Buffer,
  live: () => boolean,
) {
  const params = args(cfg, d, min)
  await privateDir(params[0]!)
  if (!live()) throw Error('Missing drive lease')
  const base = await mkdtemp(join(cfg.root, 'lease-'))
  const exp = join(base, 'export')
  const mount = join(exp, 'projects')
  await mkdir(exp, { mode: 0o700 })
  await mkdir(mount, { mode: 0o700 })
  await chmod(exp, 0o555)
  const child = spawn(cfg.bin, ['mount', ...params, mount], { stdio: 'pipe', env })
  let healthy = true,
    closing = false,
    sequence = min
  const error = new Error('Private drive unavailable')
  type Request = {
    state: string
    resolve: (a: DriveUsage) => void
    reject: (e: Error) => void
    timer: NodeJS.Timeout
  }
  let waiting: Request | undefined
  const timer = setInterval(() => {
    if (!live() || !healthy) {
      terminate()
      return
    }
    if (!child.stdin.write('.')) terminate()
  }, 900)
  timer.unref()
  const exited = once(child, 'close').catch(() => [-1])
  function terminate() {
    healthy = false
    clearInterval(timer)
    if (waiting) {
      clearTimeout(waiting.timer)
      waiting.reject(error)
      waiting = undefined
    }
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
  function ask(state: string, command?: string): Promise<DriveUsage> {
    return new Promise((resolve, reject) => {
      if (!healthy || waiting) return reject(error)
      waiting = { state, resolve, reject, timer: setTimeout(terminate, 9000) }
      if (command) child.stdin.write(command)
    })
  }
  child.once('error', terminate).once('close', terminate)
  for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe.on('error', terminate)
  child.stderr.resume()
  const lines = createInterface({ input: child.stdout })
  lines.on('line', (line) => {
    if (!waiting) return terminate()
    try {
      const a = receipt(d, sequence, waiting.state, line)
      sequence = a.seq
      clearTimeout(waiting.timer)
      waiting.resolve(a)
      waiting = undefined
    } catch {
      terminate()
    }
  })
  let saved: Promise<DriveUsage> | undefined
  async function detach() {
    terminate()
    await exited
    await removeExport(base).catch(async () => {
      // Recover from a killed FUSE process on this exact private export only.
      await exec('fusermount3', ['-u', mount], { env, timeout: 3000 }).catch(() => {})
      await removeExport(base).catch(() => {})
    })
  }
  try {
    const ready = ask('ready')
    child.stdin.write(key)
    await ready
    if (!live() || !healthy || (await lstat(mount)).dev === (await lstat(exp)).dev) throw error
    return {
      args: driveArgs(cfg.uid, cfg.gid, exp),
      image: cfg.image,
      uid: cfg.uid,
      gid: cfg.gid,
      alive: () => healthy && !closing,
      barrier() {
        if (!live() || closing) return Promise.reject(error)
        saved ??= ask('saved', 'F').finally(() => {
          saved = undefined
        })
        return saved
      },
      async close() {
        closing = true
        clearInterval(timer)
        try {
          if (saved) await saved
          const last = await ask('closed', 'Q')
          if ((await exited)[0] !== 0) throw error
          return last
        } finally {
          await detach()
        }
      },
    }
  } catch {
    await detach()
    throw error
  }
}

export async function removeRetiredDisk(cfg: DriveConfig, disk: string) {
  const { stdout } = await exec(cfg.bin, ['retire', cfg.root, id.parse(disk)], {
    env,
    timeout: 10000,
    maxBuffer: 128,
    killSignal: 'SIGKILL',
  })
  if (!/^[0-9]+\n$/.test(stdout)) throw Error('Invalid retirement receipt')
  return count.parse(Number(stdout))
}
