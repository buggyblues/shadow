import { spawn } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { connect, isIPv4, type Socket } from 'node:net'
import { networkInterfaces } from 'node:os'
import { isAbsolute } from 'node:path'
import { z } from 'zod'

// A pinned policy remains restricted to its dedicated addresses. Dynamic DNS
// requires an explicit public-https grant and the separate Rust relay.
const host = z
  .string()
  .max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/)
const address = z.string().refine((ip) => {
  if (!isIPv4(ip)) return false
  const [a, b, c] = ip.split('.').map(Number)
  return (
    !!a &&
    a < 224 &&
    a !== 10 &&
    a !== 127 &&
    !(a === 100 && b! >= 64 && b! <= 127) &&
    !(a === 169 && b === 254) &&
    !(a === 172 && b! >= 16 && b! <= 31) &&
    !(a === 192 && (b === 0 || b === 168 || b === 88)) &&
    !(a === 198 && (b === 18 || b === 19 || b === 51)) &&
    !(a === 203 && b === 0 && c === 113) &&
    ip !== '168.63.129.16'
  )
})
const bytes = z.number().int().positive().max(1073741824)
const uuid = z.string().uuid()
const cidr = z.string().refine((value) => {
  const parts = value.split('/')
  return parts.length === 2 && isIPv4(parts[0]!) && /^(?:[0-9]|[12][0-9]|3[0-2])$/.test(parts[1]!)
})
const policy = z.union([
  z.object({ userId: uuid, destinations: z.record(host, address), bytes }).strict(),
  z
    .object({
      userId: uuid,
      mode: z.literal('public-https'),
      bytes,
      // Include all public NAT/VIP and infrastructure ranges not visible on a local interface.
      denyCidrs: z.array(cidr).min(1).max(128),
      denyDomains: z.array(host).max(128).default([]),
    })
    .strict(),
])
type Policy = z.infer<typeof policy>
export function computerEgress(
  grant: { id: string; userId: string },
  raw = process.env.SHADOW_COMPUTER_EGRESS,
) {
  if (!raw) return
  // Validate only the matched grant. A bad rule must not prevent an unrelated
  // owner from starting their desktop, or turn into a more permissive fallback.
  const entries = z.record(z.string(), z.unknown()).parse(JSON.parse(raw))
  if (!uuid.safeParse(grant.id).success || !Object.hasOwn(entries, grant.id)) return
  const p = policy.parse(entries[grant.id])
  if (p.userId === grant.userId && ('mode' in p || Object.keys(p.destinations).length > 0)) return p
}

export function egressArgs(p: Policy | undefined, hasDrive = false) {
  if (!p) return []
  const proxy = 'http://127.0.0.1:3128'
  const local = '127.0.0.1,localhost,::1'
  return [
    ...('mode' in p
      ? [
          ...(hasDrive
            ? []
            : ['--tmpfs', '/scratch:rw,nosuid,nodev,exec,size=128m,uid=1000,gid=1000,mode=0700']),
          '--env',
          'COMPUTER_PUBLIC_HTTPS=1',
          '--env',
          'NODE_USE_ENV_PROXY=1',
        ]
      : ['--env', 'COMPUTER_HTTPS_HOSTS=' + Object.keys(p.destinations).join(',')]),
    '--env',
    'HTTPS_PROXY=' + proxy,
    '--env',
    'https_proxy=' + proxy,
    '--env',
    'NO_PROXY=' + local,
    '--env',
    'no_proxy=' + local,
  ]
}

// The host relay and guest speak HTTP/2 over two private pipes. Neither the
// policy nor the Docker API is exposed inside the desktop. An independent
// heartbeat also cuts traffic when this gateway stalls or loses authority.
async function publicEgress(
  cid: string,
  p: Extract<Policy, { mode: string }>,
  live: () => boolean,
) {
  const bin = process.env.SHADOW_EGRESS_BIN
  if (!bin || !isAbsolute(bin) || !live()) throw Error('Missing egress relay or lease')
  const file = await stat(bin)
  if (!file.isFile() || file.mode & 0o022 || !live()) throw Error('Unsafe egress binary or lease')
  const local = Object.values(networkInterfaces()).flatMap((list) =>
    (list ?? []).filter((n) => n.family === 'IPv4').map((n) => n.cidr ?? n.address + '/32'),
  )
  const relay = spawn(bin, ['relay'], {
    env: {
      NINOID_EGRESS_POLICY: JSON.stringify({
        bytes: p.bytes,
        denyDomains: p.denyDomains,
        denyCidrs: [...new Set([...p.denyCidrs, ...local])],
      }),
    },
    stdio: 'pipe',
  })
  const guest = spawn('docker', ['exec', '-i', cid, '/opt/ninoid-egress', 'guest'], {
    stdio: 'pipe',
  })
  const children = [relay, guest]
  let closed = false
  let heartbeat: NodeJS.Timeout | undefined
  function close() {
    if (closed) return
    closed = true
    clearInterval(heartbeat)
    for (const job of children) {
      job.stdin.destroy()
      job.stdout.destroy()
      job.stderr.destroy()
      if (job.exitCode === null && job.signalCode === null) job.kill()
    }
  }
  await new Promise<void>((resolve, reject) => {
    const started = new Set<typeof relay>()
    function fail() {
      clearTimeout(timer)
      close()
      reject(Error('Computer network unavailable'))
    }
    const timer = setTimeout(fail, 8000)
    for (const job of children) {
      job.once('error', fail).once('exit', fail)
      for (const pipe of [job.stdin, job.stdout, job.stderr]) pipe.on('error', fail)
      let greeting = ''
      job.stderr.on('data', (data: Buffer) => {
        if (closed || started.has(job)) return
        greeting += data.toString('utf8')
        if (!'ready\n'.startsWith(greeting)) return fail()
        if (greeting !== 'ready\n') return
        if (!live()) return fail()
        started.add(job)
        if (job === relay) {
          heartbeat = setInterval(() => {
            if (!live() || !relay.kill('SIGUSR1')) fail()
          }, 500)
          heartbeat.unref()
        }
        if (started.size === 2) {
          clearTimeout(timer)
          resolve()
        }
      })
    }
    relay.stdout.pipe(guest.stdin)
    guest.stdout.pipe(relay.stdin)
  })
  return close
}

export async function startEgress(cid: string, p: Policy, live: () => boolean) {
  if ('mode' in p) return publicEgress(cid, p, live)
  const { destinations } = p
  const child = spawn('docker', ['exec', '-i', cid, 'python3', '-I', '/opt/egress.py'], {
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const sockets = new Map<number, Socket>()
  let remaining = p.bytes
  let requests = 4096
  let stopped = false
  const check = setInterval(() => {
    if (!live()) close()
  }, 500)
  check.unref()
  function close() {
    if (stopped) return
    stopped = true
    clearInterval(check)
    for (const socket of sockets.values()) socket.destroy()
    sockets.clear()
    child.stdin.destroy()
    child.kill()
  }
  function send(frame: object) {
    if (stopped) return
    if (child.stdin.writableLength > 524288) return close()
    child.stdin.write(JSON.stringify(frame) + '\n')
  }
  function charge(bytes: number) {
    remaining -= bytes
    if (!live() || remaining < 0) close()
    return !stopped
  }
  function receive(line: string) {
    const { id, host: name, data } = JSON.parse(line)
    if (!Number.isSafeInteger(id) || id < 1 || !live()) return close()
    const existing = sockets.get(id)
    if (name !== undefined) {
      if (--requests < 0 || existing) return close()
      if (typeof name !== 'string' || !Object.hasOwn(destinations, name) || sockets.size >= 8)
        return send({ id })
      const socket = connect({ host: destinations[name]!, port: 443, family: 4 })
      sockets.set(id, socket)
      socket.setTimeout(30000, () => socket.destroy())
      socket.on('connect', () => {
        if (charge(0)) send({ id, open: true })
      })
      socket.on('data', (chunk: Buffer) => {
        if (!charge(chunk.length)) return
        for (let offset = 0; offset < chunk.length; offset += 16384)
          send({ id, data: chunk.subarray(offset, offset + 16384).toString('base64') })
      })
      socket.on('error', () => socket.destroy())
      socket.on('close', () => {
        sockets.delete(id)
        send({ id })
      })
    } else if (existing) {
      if (typeof data !== 'string' || existing.writableLength > 262144) return existing.destroy()
      const bytes = Buffer.from(data, 'base64')
      if (charge(bytes.length)) existing.write(bytes)
    }
  }
  await new Promise<void>((resolve, reject) => {
    let ready = false
    let buffer = ''
    const fail = () => {
      clearTimeout(timer)
      close()
      reject(Error('Computer egress unavailable'))
    }
    const timer = setTimeout(fail, 8000)
    child.on('error', fail).on('close', fail)
    child.stdin.on('error', fail)
    child.stdout
      .on('error', fail)
      .setEncoding('utf8')
      .on('data', (part: string) => {
        try {
          buffer += part
          while (!stopped && buffer.includes('\n')) {
            const end = buffer.indexOf('\n')
            if (end > 24000) return fail()
            const line = buffer.slice(0, end)
            buffer = buffer.slice(end + 1)
            if (!ready) {
              if (line !== '{"ready":true}') return fail()
              ready = true
              clearTimeout(timer)
              resolve()
            } else receive(line)
          }
          if (buffer.length > 24000) fail()
        } catch {
          fail()
        }
      })
  })
  return close
}
