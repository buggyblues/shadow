import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import type { Duplex } from 'node:stream'
import { fileURLToPath } from 'node:url'

import { WebSocket, WebSocketServer } from 'ws'
import { z } from 'zod'
import type { Database } from '../db'
import { computerEgress, egressArgs, startEgress } from '../lib/computer-egress'
import { hostCapacity, runtimeLimits } from '../lib/computer-runtime'
import { docker } from '../lib/harness-docker'
import { workspaceBucket } from '../lib/workspace-objects'
import type { Entry } from '../lib/workspace-transfer'
import {
  type AccessGrant,
  accessOwner,
  authorizeBotTool,
  type ComputerToolPayload,
  consumeAccess,
  type GatewayToolReply,
  gatewayToolEnvelope,
  isDesktopToolOp,
  toolAllowedForAccess,
  validAccess,
} from '../modules/compute/services/computer-access.service'
import {
  type AttachedDrive,
  attachDrive,
  collectDrive,
  driveOffer,
} from '../modules/compute/services/computer-drive.service'
import {
  markLoginFailure,
  restoreHome,
  retainsLogins,
  saveHome,
} from '../modules/compute/services/computer-home'
import {
  advertiseAccess,
  computerReady,
  finishComputer,
  pulseComputer,
  reserveComputer,
  saveBlocked,
  withdrawAccess,
} from '../modules/compute/services/workstation.service'
import { syncRoom } from '../modules/storage/services/room-workspace.service'
import { snapshotRow } from '../modules/storage/services/sandbox-workspace.service'
import { tree } from '../modules/storage/services/shared-workspace.service'
import { seedContainer } from '../modules/storage/services/workspace-seed.service'

const terminal = z.union([
  z.object({ input: z.string().max(65536) }).strict(),
  z
    .object({ cols: z.number().int().min(1).max(500), rows: z.number().int().min(1).max(300) })
    .strict(),
])
const file = z
  .object({
    op: z.enum(['list', 'mkdir', 'read', 'write', 'delete']),
    path: z.string().max(512),
    data: z.string().max(1400000).optional(),
  })
  .strict()
const binary = (g: AccessGrant) => g.mode === 'desktop' || g.mode === 'port'

// Track client-to-server RFB frames on a human noVNC stream so watching
// (FramebufferUpdateRequest) stays uninterrupted while keyboard/pointer/cut-text
// input participates in desktop mutual exclusion with Bots.
export class RfbInputTracker {
  private stage: 'version' | 'security' | 'init' | 'messages' | 'passthrough' = 'version'
  private buf: Buffer = Buffer.alloc(0)

  process(chunk: Buffer, allowHumanInput: () => boolean): Buffer {
    if (this.stage === 'passthrough') {
      return allowHumanInput() ? chunk : Buffer.alloc(0)
    }
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk
    const out: Buffer[] = []
    while (this.buf.length) {
      if (this.stage === 'version') {
        if (this.buf.length < 12) break
        out.push(this.buf.subarray(0, 12))
        this.buf = this.buf.subarray(12)
        this.stage = 'security'
        continue
      }
      if (this.stage === 'security') {
        out.push(this.buf.subarray(0, 1))
        this.buf = this.buf.subarray(1)
        this.stage = 'init'
        continue
      }
      if (this.stage === 'init') {
        out.push(this.buf.subarray(0, 1))
        this.buf = this.buf.subarray(1)
        this.stage = 'messages'
        continue
      }
      const type = this.buf[0]!
      let length = -1
      let isInput = false
      if (type === 0) length = 20
      else if (type === 2) {
        if (this.buf.length < 4) break
        length = 4 + this.buf.readUInt16BE(2) * 4
      } else if (type === 3) length = 10
      else if (type === 4) {
        length = 8
        isInput = true
      } else if (type === 5) {
        length = 6
        isInput = true
      } else if (type === 6) {
        if (this.buf.length < 8) break
        // Extended clipboard messages carry a negative signed byte count.
        const signedLength = this.buf.readInt32BE(4)
        const textLen = Math.abs(signedLength)
        if (textLen > 1048576) {
          this.stage = 'passthrough'
          const rest = this.buf
          this.buf = Buffer.alloc(0)
          if (allowHumanInput()) out.push(rest)
          break
        }
        length = 8 + textLen
        if (this.buf.length < length) break
        // Only the exact noVNC capability announcement is passive. Clipboard
        // notifications, text and other extensions still require input access.
        isInput = !(
          signedLength === -8 &&
          this.buf.readUInt32BE(8) === 0x1f000001 &&
          this.buf.readUInt32BE(12) === 0
        )
      } else if (type === 150) {
        // EnableContinuousUpdates describes the viewer's update rectangle.
        length = 10
      } else if (type === 248) {
        // A Fence carries a one-byte payload length, at most 64 bytes.
        if (this.buf.length < 9) break
        const size = this.buf[8]!
        if (size <= 64) length = 9 + size
      } else if (type === 255) {
        if (this.buf.length < 2) break
        if (this.buf[1] === 0) {
          length = 12
          isInput = true
        }
      }
      if (length < 0) {
        // Unknown extension message: fall back conservatively without corrupting framing.
        this.stage = 'passthrough'
        const rest = this.buf
        this.buf = Buffer.alloc(0)
        if (allowHumanInput()) out.push(rest)
        break
      }
      if (this.buf.length < length) break
      const frame = this.buf.subarray(0, length)
      this.buf = this.buf.subarray(length)
      if (!isInput || allowHumanInput()) out.push(frame)
    }
    return out.length === 1 ? out[0]! : Buffer.concat(out)
  }
}

// Per-computer mutual exclusion for :1 desktop control across human noVNC
// viewers and multiple Bots. Human input always preempts an idle Bot lease
// and pauses Bot desktop mutations; active Bot calls drop in-flight human
// input frames and reject competing Bots with desktop_busy.
export class DesktopArbitrator {
  private humanInputAt = Number.NEGATIVE_INFINITY
  private bot: { owner: string; active: boolean; expiresAt: number } | null = null
  constructor(
    private readonly humanHoldMs = 5000,
    private readonly botLeaseMs = 10000,
  ) {}

  onHumanInput(now = performance.now()): boolean {
    if (this.bot?.active) return false
    this.bot = null
    this.humanInputAt = now
    return true
  }

  acquireBot(owner: string, isMutation: boolean, now = performance.now()): (() => void) | null {
    if (isMutation && now >= this.humanInputAt && now - this.humanInputAt < this.humanHoldMs) {
      return null
    }
    if (this.bot) {
      if (this.bot.active) return null
      if (this.bot.owner !== owner && now < this.bot.expiresAt) return null
    }
    this.bot = { owner, active: true, expiresAt: now + this.botLeaseMs }
    let released = false
    return (doneAt = performance.now()) => {
      if (released) return
      released = true
      if (this.bot && this.bot.owner === owner) {
        this.bot.active = false
        this.bot.expiresAt = doneAt + this.botLeaseMs
      }
    }
  }
}

const toolErrorStatus: Record<string, number> = {
  invalid_request: 400,
  invalid_path: 400,
  invalid_data: 400,
  invalid_target: 400,
  invalid_key: 400,
  invalid_text: 400,
  denied: 403,
  not_found: 404,
  conflict: 409,
  too_large: 413,
  browser_unavailable: 503,
  desktop_unavailable: 503,
}

export async function executeContainerTool(
  cid: string,
  request: ComputerToolPayload,
  timeoutMs = 15000,
): Promise<GatewayToolReply> {
  return new Promise<GatewayToolReply>((resolve) => {
    let settled = false
    const finish = (reply: GatewayToolReply) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      resolve(reply)
    }
    const child = spawn('docker', ['exec', '-i', cid, 'python3', '-I', '/opt/computer_tools.py'], {
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    const timer = setTimeout(
      () => finish({ ok: false, status: 504, error: 'tool_timeout' }),
      timeoutMs,
    )
    timer.unref()
    const chunks: Buffer[] = []
    let bytes = 0
    child.once('error', () => finish({ ok: false, status: 502, error: 'failed' }))
    child.stdin.on('error', () => {})
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > 2 * 1024 * 1024) return finish({ ok: false, status: 502, error: 'too_large' })
      chunks.push(chunk)
    })
    child.once('close', () => {
      if (settled) return
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim()
        const parsed = JSON.parse(text) as Record<string, unknown>
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return finish({ ok: false, status: 502, error: 'failed' })
        }
        if (typeof parsed.error === 'string' && /^[a-z_]{1,40}$/.test(parsed.error)) {
          return finish({
            ok: false,
            status: toolErrorStatus[parsed.error] ?? 502,
            error: parsed.error,
          })
        }
        finish({ ok: true, result: parsed })
      } catch {
        finish({ ok: false, status: 502, error: 'failed' })
      }
    })
    child.stdin.end(JSON.stringify(request))
  })
}
const nameOf = (g: AccessGrant) =>
  'shadow-access-' + createHash('sha256').update(g.lease).digest('hex').slice(0, 32)

async function start(
  db: Database,
  g: AccessGrant,
  image: string,
  base: Entry[],
  home: boolean,
  egress?: ReturnType<typeof computerEgress>,
  drive?: AttachedDrive,
) {
  const uid = drive?.uid ?? 1000
  const gid = drive?.gid ?? 1000
  const head = await snapshotRow(db, g.userId, g.workspaceId)
  if (!head) throw Error('Missing workspace')
  const revision = head.revision
  if (workspaceBucket()) base.push(...(await tree(head)))
  const chromium =
    (await docker(
      'image',
      'inspect',
      '--format',
      '{{index .Config.Labels "shadow.browser"}}',
      image,
    )) === 'chromium'
  const cid = await docker(
    'run',
    '--pull=never',
    '--rm',
    '-d',
    '--init',
    '--name',
    nameOf(g),
    '--network=none',
    ...(home ? ['--env', 'COMPUTER_PRIVATE_HOME=1'] : []),
    ...egressArgs(egress, !!drive),
    ...(drive?.args ?? []),
    ...(home && drive?.logins ? ['--env', 'NINOID_DRIVE_LOGINS=1'] : []),
    '--read-only',
    // A PTY hangup can dump Chromium memory into /work, leaking profile data
    // and exceeding the snapshot budget. Disable core files for all guest processes.
    '--ulimit',
    'core=0:0',
    '--user',
    uid + ':' + gid,
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    ...(chromium
      ? [
          '--security-opt',
          'seccomp=' +
            fileURLToPath(
              new URL(
                '../../../cloud/images/computer-access/chromium-seccomp.json',
                import.meta.url,
              ),
            ),
        ]
      : []),
    '--log-driver',
    'none',
    '--pids-limit',
    '256',
    ...runtimeLimits(g.spec),
    '--tmpfs',
    '/tmp:rw,nosuid,nodev,noexec,size=128m,mode=1777',
    '--tmpfs',
    `/work:rw,nosuid,nodev,size=${g.spec.diskMiB}m,uid=${uid},gid=${gid},mode=0700`,
    '--entrypoint',
    'python3',
    image,
    '-I',
    '/opt/bridge.py',
    'desktop',
  )
  try {
    if (drive) {
      // Refuse a read-only recursive bind, disconnected FUSE or plain empty
      // directory. Never start an enrolled computer on temporary storage.
      if (
        !drive.alive() ||
        (await docker(
          'exec',
          cid,
          'python3',
          '-I',
          '-c',
          [
            'import os',
            'p=os.path.realpath("/projects")',
            'ok=(p=="/mnt/ninoid/projects" and os.path.ismount(p) and os.stat(p).st_uid==os.getuid()',
            ' and os.statvfs("/mnt/ninoid").f_flag & os.ST_RDONLY and not os.statvfs(p).f_flag & os.ST_RDONLY',
            ' and os.access(p,os.W_OK|os.X_OK) and not os.path.exists("/dev/fuse"))',
            'print("mounted" if ok else "invalid")',
          ].join('\n'),
        )) !== 'mounted'
      )
        throw Error('Missing private drive')
    }
    if (home) await restoreHome(db, g, cid)
    await seedContainer(db, { ...g, revision }, cid)
    return cid
  } catch (error) {
    await docker('rm', '-f', cid).catch(() => {})
    throw error
  }
}

function bridge(
  ws: WebSocket,
  cid: string,
  g: AccessGrant,
  admitted: () => boolean,
  activity: () => void,
  sync: () => Promise<unknown>,
  desktop?: DesktopArbitrator,
) {
  const args = binary(g)
    ? ['tcp', String(g.mode === 'desktop' ? 5900 : g.port)]
    : g.mode === 'preview'
      ? ['preview', String(g.port)]
      : [g.mode]
  const child = spawn('docker', ['exec', '-i', cid, 'python3', '/opt/bridge.py', ...args], {
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const rfb = g.mode === 'desktop' && desktop ? new RfbInputTracker() : undefined
  const fail = () => ws.terminate()
  child.once('error', fail)
  child.stdin.on('error', fail)
  child.stdout.on('error', fail)
  child.once('close', (code) => ws.close(code === 0 ? 1000 : 1011))
  ws.on('error', fail)
  ws.once('close', () => {
    child.stdin.end()
    child.kill()
  })
  const output = (data: Buffer | string) => {
    if (ws.readyState !== WebSocket.OPEN) return
    if (!admitted()) return fail()
    if (ws.bufferedAmount > 4194304) return fail()
    ws.send(data)
  }
  if (g.mode === 'files' || g.mode === 'preview') {
    // Container output is untrusted. Bound lines even if the process is replaced.
    let pending = 0
    child.stdout.on('data', (b: Buffer) => {
      pending += b.length
      if (pending > 8 * 1024 * 1024) fail()
    })
    createInterface({ input: child.stdout }).on('line', (line) => {
      pending = 0
      output(line)
    })
  } else child.stdout.on('data', output)
  ws.on('message', (raw, isBinary) => {
    try {
      if (!admitted()) return fail()
      const data = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw as Buffer)
      if (binary(g)) {
        if (!isBinary) return fail()
        const payload = rfb && desktop ? rfb.process(data, () => desktop.onHumanInput()) : data
        if (payload.length && !child.stdin.write(payload)) ws.pause()
      } else {
        if (isBinary || g.mode === 'preview') return fail()
        const input = JSON.parse(data.toString())
        if (g.mode === 'files' && input?.op === 'sync') {
          activity()
          void sync()
            .then((result) => output(JSON.stringify(result)))
            .catch(() => output('{"error":true}'))
          return
        }
        const message = (g.mode === 'terminal' ? terminal : file).parse(input)
        if (!child.stdin.write(JSON.stringify(message) + '\n')) ws.pause()
      }
      activity()
    } catch {
      fail()
    }
  })
  child.stdin.on('drain', () => ws.resume())
}

type Room = {
  base: Entry[]
  syncing?: Promise<unknown>
  seeded?: boolean
  draining?: boolean
  drainingTask?: Promise<boolean>
  recovering?: boolean
  synced: number
  grant: AccessGrant
  container: Promise<string>
  clients: Set<WebSocket>
  desktop: DesktopArbitrator
  drive?: AttachedDrive
  releasing?: boolean
  closeEgress?: () => void
  privateHome: boolean
  homeCheckedAt?: number
  pending: number
  active: boolean
  checking: boolean
  checked: number
}

// Measure from the start of the last successful check. A delayed response
// or a suspended gateway must not give an old disk another full grace period.
const fresh = (checked: number, now = performance.now()) => now >= checked && now - checked < 12000

export function roomAllows(
  room: Pick<Room, 'grant' | 'draining' | 'checked'>,
  grant: AccessGrant,
  now = performance.now(),
) {
  const owner = room.grant
  return (
    !room.draining &&
    fresh(room.checked, now) &&
    owner.lease === grant.lease &&
    owner.generation === grant.generation &&
    owner.id === grant.id &&
    owner.hostingId === grant.hostingId &&
    owner.workspaceId === grant.workspaceId &&
    owner.userId === grant.userId
  )
}

export type AccessGatewayOptions = {
  humanHoldMs?: number
  botLeaseMs?: number
  runTool?: (cid: string, request: ComputerToolPayload) => Promise<GatewayToolReply>
}

export function accessGateway(
  db: Database,
  daemon: string,
  image: string,
  users: Set<string>,
  limit: number,
  options: AccessGatewayOptions = {},
) {
  if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw Error('Pin access image by ID')
  const runTool = options.runTool ?? executeContainerTool
  const rooms = new Map<string, Room>()
  const epochs = new WeakMap<WebSocket, string | null>()
  const upgrading = new Set<Duplex>()
  const server = createServer((_, res) => res.writeHead(404).end())
  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: 1500000,
    perMessageDeflate: false,
    handleProtocols: () => 'binary',
  })
  const toolSockets = new WebSocketServer({
    noServer: true,
    maxPayload: 1600000,
    perMessageDeflate: false,
    handleProtocols: () => 'tools',
  })
  function current(key: string, r: Room) {
    return !closed && rooms.get(key) === r && users.has(r.grant.userId) && fresh(r.checked)
  }
  async function dispose(key: string, r: Room) {
    if (rooms.get(key) !== r) return false
    r.releasing = r.draining && current(key, r)
    rooms.delete(key)
    r.closeEgress?.()
    for (const ws of r.clients) ws.terminate()
    let removed = false
    try {
      await docker('rm', '-f', await r.container)
      removed = true
    } catch {
      // Startup can fail after attaching the drive but before Docker has an ID.
    }
    try {
      await r.drive?.close()
      return removed
    } catch {
      return false
    }
  }
  async function flush(r: Room, explicit = false): Promise<unknown> {
    const key = nameOf(r.grant)
    if (!current(key, r)) throw Error('Closed session')
    // An explicit save must observe writes made while the periodic scan was running.
    if (r.syncing) {
      if (!explicit) return r.syncing
      await r.syncing.catch(() => {})
      if (!current(key, r)) throw Error('Closed session')
      if (r.syncing) return r.syncing
    }
    r.synced = Date.now()
    r.syncing = r.container
      .then(async (cid) => {
        if (!current(key, r)) throw Error('Closed session')
        await r.drive?.save(explicit)
        let savedHome = false
        if (
          r.privateHome &&
          (explicit || !r.homeCheckedAt || Date.now() - r.homeCheckedAt >= 30000)
        ) {
          try {
            await saveHome(db, r.grant, cid, r.draining)
            savedHome = true
          } catch {
            await markLoginFailure(db, r.grant)
            // Keep synchronizing normal files, but never acknowledge a manual
            // save or dispose the guest when the personal snapshot failed.
            if (explicit) throw Error('Private home save failed')
          } finally {
            r.homeCheckedAt = Date.now()
          }
        }
        return syncRoom(db, r.grant, cid, r.base, savedHome)
      })
      .then(({ entries, ...receipt }) => {
        r.base = entries
        return receipt
      })
      .finally(() => {
        r.syncing = undefined
      })
    return r.syncing
  }
  function openRoom(grant: AccessGrant, checked: number, home = false) {
    const base: Entry[] = []
    const egress = computerEgress(grant)
    const room: Room = {
      base,
      synced: Date.now(),
      grant,
      privateHome: home,
      container: Promise.resolve()
        .then(async () => {
          room.drive = await attachDrive(
            db,
            daemon,
            grant,
            () => current(nameOf(grant), room) || (!!room.releasing && fresh(room.checked)),
          )
          if (!current(nameOf(grant), room)) throw Error('Expired workstation')
          return start(db, grant, room.drive?.image ?? image, base, home, egress, room.drive)
        })
        .then(async (cid) => {
          if (egress) {
            try {
              room.closeEgress = await startEgress(
                cid,
                egress,
                () => current(nameOf(grant), room) && !room.draining,
              )
            } catch (error) {
              await docker('rm', '-f', cid).catch(() => {})
              throw error
            }
          }
          return cid
        }),
      clients: new Set(),
      desktop: new DesktopArbitrator(options.humanHoldMs, options.botLeaseMs),
      pending: 0,
      active: true,
      checking: false,
      checked,
    }
    rooms.set(nameOf(grant), room)
    return room
  }
  let stopping = false
  let closed = false
  let admitting = false
  let advertised = 0
  let advertisement: string | undefined
  let collecting = false
  const pending = new Set<Promise<unknown>>()
  function track(task: Promise<unknown>) {
    pending.add(task)
    const done = () => pending.delete(task)
    void task.then(done, done)
  }
  async function provision() {
    if (stopping || admitting || !workspaceBucket() || !server.listening) return
    admitting = true
    try {
      if (Date.now() - advertised > 5000) {
        const [cores, bytes] = (await docker('info', '--format', '{{.NCPU}} {{.MemTotal}}')).split(
          ' ',
        )
        if (stopping || (await docker('image', 'inspect', '--format', '{{.Id}}', image)) !== image)
          return
        if (stopping) return
        const drive = await driveOffer(daemon)
        if (stopping) return
        advertisement = await advertiseAccess(
          db,
          daemon,
          limit,
          users,
          hostCapacity(Number(cores), Math.floor(Number(bytes) / 1048576)),
          drive,
        )
        if (stopping && advertisement) await withdrawAccess(db, daemon, advertisement)
        advertised = Date.now()
        if (!stopping && drive && !collecting && process.env.SHADOW_DRIVE_COLLECT === '1') {
          collecting = true
          track(
            collectDrive(db, daemon)
              .catch(() => {
                console.warn('Retired drive retained for inspection')
              })
              .finally(() => {
                collecting = false
              }),
          )
        }
      }
      if (rooms.size >= limit || stopping) return
      const checked = performance.now()
      const grant = await reserveComputer(db, daemon)
      if (!grant) return
      if (stopping || !fresh(checked) || !users.has(grant.userId) || rooms.size >= limit) {
        await finishComputer(db, grant)
        return
      }
      const home = await retainsLogins(db, grant).catch(() => null)
      if (home === null || stopping || !fresh(checked) || rooms.size >= limit) {
        await finishComputer(db, grant, home === null)
        return
      }
      const room = openRoom(grant, checked, home)
      const key = nameOf(grant)
      track(
        room.container
          .then(async () => {
            if (stopping) return
            if (!current(key, room)) {
              await dispose(key, room)
              return
            }
            room.seeded = true
            if (!(await computerReady(db, grant))) await check(key, room)
          })
          .catch(async () => {
            await dispose(key, room)
            await finishComputer(db, grant, true)
          }),
      )
    } finally {
      admitting = false
    }
  }
  const allocate = () => track(provision())
  const allocator = setInterval(allocate, 1000)
  allocator.unref()
  server.on('listening', allocate)
  function findWorkstationRoom(computerId: string, userId: string, workspaceId: string) {
    for (const [key, room] of rooms) {
      if (
        room.grant.id === computerId &&
        room.grant.userId === userId &&
        room.grant.workspaceId === workspaceId &&
        !room.grant.hostingId &&
        !room.privateHome &&
        !room.drive &&
        !room.draining &&
        room.seeded &&
        current(key, room)
      ) {
        return { key, room }
      }
    }
    return undefined
  }
  function handleToolSocket(ws: WebSocket) {
    const sendAndClose = (reply: GatewayToolReply) => {
      clearTimeout(idleTimer)
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(reply))
        ws.close(1000)
      }
    }
    const idleTimer = setTimeout(() => ws.terminate(), 5000)
    idleTimer.unref()
    ws.on('error', () => ws.terminate())
    ws.once('close', () => clearTimeout(idleTimer))
    ws.once('message', (raw, isBinary) => {
      clearTimeout(idleTimer)
      if (isBinary || stopping) {
        sendAndClose({ ok: false, status: 400, error: 'invalid_request' })
        return
      }
      void (async () => {
        let envelope
        try {
          const text = (
            Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw as Buffer)
          ).toString('utf8')
          const parsed = gatewayToolEnvelope.safeParse(JSON.parse(text))
          if (!parsed.success) {
            sendAndClose({ ok: false, status: 400, error: 'invalid_request' })
            return
          }
          envelope = parsed.data
        } catch {
          sendAndClose({ ok: false, status: 400, error: 'invalid_request' })
          return
        }
        const auth = await authorizeBotTool(db, envelope.computerId, envelope.token, {
          turnId: envelope.turnId,
          claimId: envelope.claimId,
          generation: envelope.generation,
        })
        if (!auth || !users.has(auth.userId)) {
          sendAndClose({ ok: false, status: 401, error: 'unauthorized' })
          return
        }
        if (
          !auth.ownerPrivateTurn ||
          !toolAllowedForAccess(envelope.request.op, auth.computerAccess)
        ) {
          sendAndClose({ ok: false, status: 403, error: 'access_denied' })
          return
        }
        const match = findWorkstationRoom(auth.computerId, auth.userId, auth.workspaceId)
        if (!match) {
          sendAndClose({ ok: false, status: 409, error: 'workstation_unavailable' })
          return
        }
        const { key, room } = match
        if (
          !(await validAccess(db, daemon, room.grant, true)) ||
          !current(key, room) ||
          room.draining
        ) {
          sendAndClose({ ok: false, status: 409, error: 'workstation_unavailable' })
          return
        }
        let releaseDesktop: (() => void) | undefined
        // Neither a workspace grant nor a desktop grant includes retained logins.
        // Even a workspace write can change code a logged-in human later executes.
        if (room.privateHome) {
          sendAndClose({ ok: false, status: 403, error: 'access_denied' })
          return
        }
        if (isDesktopToolOp(envelope.request.op)) {
          const release = room.desktop.acquireBot(
            auth.hostingId,
            envelope.request.op !== 'screenshot',
          )
          if (!release) {
            sendAndClose({ ok: false, status: 409, error: 'desktop_busy' })
            return
          }
          releaseDesktop = release
        }
        room.pending++
        try {
          const cid = await room.container
          if (!current(key, room) || room.draining) {
            sendAndClose({ ok: false, status: 409, error: 'workstation_unavailable' })
            return
          }
          const reply = await runTool(cid, envelope.request)
          room.active = true
          sendAndClose(reply)
        } finally {
          room.pending--
          releaseDesktop?.()
        }
      })().catch(() => sendAndClose({ ok: false, status: 502, error: 'failed' }))
    })
  }
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy())
    const reject = () => socket.destroy()
    const protocols = req.headers['sec-websocket-protocol']?.split(',').map((v) => v.trim())
    if (stopping || req.url !== '/access' || protocols?.length !== 2) return reject()
    if (protocols[0] === 'tools' && protocols[1] === 'v1') {
      toolSockets.handleUpgrade(req, socket, head, handleToolSocket)
      return
    }
    if (protocols[0] !== 'binary') return reject()
    const protocol = protocols[1]!
    upgrading.add(socket)
    void (async () => {
      const checked = performance.now()
      const grant = await consumeAccess(db, daemon, protocol)
      if (!grant || stopping || !fresh(checked) || !users.has(grant.userId)) return reject()
      const key = nameOf(grant)
      // A ticket only attaches to the exact workstation already prepared by the lease holder.
      const room = rooms.get(key)
      if (!room || !room.seeded) return reject()
      const admitted = () => !stopping && current(key, room) && roomAllows(room, grant)
      if (!admitted()) return reject()
      if (room.clients.size + room.pending >= 12) return reject()
      room.pending++
      try {
        const cid = await room.container
        if (socket.destroyed || !(await validAccess(db, daemon, grant, true)) || !admitted())
          return reject()
        sockets.handleUpgrade(req, socket, head, (ws) => {
          epochs.set(ws, grant.ownerEpoch ?? null)
          room.clients.add(ws)
          ws.once('close', () => {
            room.clients.delete(ws)
            if (
              !room.draining &&
              !room.clients.size &&
              workspaceBucket() &&
              rooms.get(key) === room
            )
              void flush(room, true).catch(() => {})
          })
          bridge(
            ws,
            cid,
            grant,
            admitted,
            () => {
              room.active = true
            },
            () => flush(room, true),
            room.desktop,
          )
        })
      } catch {
        // A failed ticket/handshake has no authority to tear down a live disk.
        reject()
      } finally {
        room.pending--
      }
    })()
      .catch(reject)
      .finally(() => upgrading.delete(socket))
  })
  async function drain(key: string, r: Room): Promise<boolean> {
    r.draining = true
    for (const socket of r.clients) socket.terminate()
    try {
      // No managed client can write before successful seeding.
      if (r.seeded) {
        try {
          await flush(r, true)
        } catch (error) {
          // A process may be finishing a write as its terminal is closed.
          // Retry only during maintenance, under the same shutdown deadline.
          if (!stopping || !current(key, r)) throw error
          await flush(r, true)
        }
      }
    } catch {
      if (stopping || !current(key, r)) {
        await dispose(key, r)
        return false
      }
      r.recovering = true
      const generation = await saveBlocked(db, r.grant)
      if (!generation || !current(key, r)) {
        await dispose(key, r)
        return false
      }
      r.grant.generation = generation
      r.recovering = false
      r.draining = false
      return false
    }
    // On a clean hand-off, release the reservation only after Docker confirms
    // the old disk is gone. If cleanup fails, leave it to the lease timeout.
    if (!(await dispose(key, r))) return false
    await finishComputer(db, r.grant)
    return true
  }
  function beginDrain(key: string, r: Room) {
    if (r.drainingTask) return
    r.drainingTask = drain(key, r)
      .catch(async () => {
        await dispose(key, r)
        return false
      })
      .finally(() => {
        r.drainingTask = undefined
      })
    track(r.drainingTask)
  }
  // Each room has its own deadline. Slow seed transfers or a stuck DB connection
  // must not postpone revocation for other users.
  async function check(key: string, r: Room) {
    if (!current(key, r) || (r.drive && !r.drive.alive())) return dispose(key, r)
    if (r.checking || r.recovering) return
    r.checking = true
    const checked = performance.now()
    try {
      const active = r.active
      r.active = false
      if (r.clients.size) {
        // Check only the clients present at query start. A late attachment
        // is validated by its own handshake. Do not tear down the disk.
        const clients = [...r.clients]
        const owner = await accessOwner(db, r.grant.userId)
        for (const client of clients) {
          if (!owner || epochs.get(client) !== owner.epoch) client.terminate()
        }
      }
      const generation = r.grant.generation
      const state = await pulseComputer(db, r.grant, active)
      // A failed final save keeps the disk but rotates its epoch. Ignore
      // an earlier pulse racing that transition; the next one uses the new epoch.
      if (r.recovering || generation !== r.grant.generation) return
      if (state === 'lost' || !current(key, r)) return dispose(key, r)
      r.checked = checked
      if (!r.seeded) return
      if (state === 'drain' && !r.draining) beginDrain(key, r)

      if (r.clients.size || !r.pending) {
        const cid = await r.container
        if (!current(key, r)) return dispose(key, r)
        await docker('exec', cid, 'touch', '/tmp/access-alive')
      }
    } catch {
      await dispose(key, r)
    } finally {
      r.checking = false
    }
  }
  const timer = setInterval(() => {
    for (const [key, r] of rooms) void check(key, r)
  }, 1500)
  timer.unref()
  // File transfers run independently of lease and heartbeat checks.
  const autosave = setInterval(() => {
    if (!workspaceBucket()) return
    for (const room of rooms.values()) {
      if (
        !room.draining &&
        room.seeded &&
        !room.pending &&
        !room.syncing &&
        Date.now() - room.synced >= 900 &&
        fresh(room.checked)
      )
        void flush(room).catch(() => {})
    }
  }, 1000)
  autosave.unref()
  function stopAdmission() {
    if (stopping) return
    stopping = true
    clearInterval(allocator)
    clearInterval(autosave)
    for (const socket of upgrading) socket.destroy()
    server.close()
    sockets.close()
    toolSockets.close()
  }
  function close() {
    if (closed) return
    stopAdmission()
    closed = true
    clearInterval(timer)
    for (const [key, r] of rooms) void dispose(key, r)
  }
  async function shutdownWithin(limitMs: number) {
    if (closed) return true
    stopAdmission()
    // Keep the independent pulse timer running until each final save and
    // disk removal has finished. A stuck worker cannot block exit forever.
    if (advertisement) track(withdrawAccess(db, daemon, advertisement))
    for (const [key, r] of rooms) beginDrain(key, r)
    let deadline: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        Promise.allSettled(pending).then((results) =>
          results.every((result) => result.status === 'fulfilled' && result.value !== false),
        ),
        new Promise<boolean>((resolve) => {
          deadline = setTimeout(() => resolve(false), limitMs)
        }),
      ])
    } finally {
      clearTimeout(deadline)
      close()
    }
  }
  let shutdownTask: Promise<boolean> | undefined
  return {
    server,
    close,
    shutdown(limitMs = 15000) {
      shutdownTask ??= shutdownWithin(limitMs)
      return shutdownTask
    },
  }
}
