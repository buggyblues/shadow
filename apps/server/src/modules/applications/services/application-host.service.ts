import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer, request } from 'node:http'
import { Duplex, Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { and, eq, isNotNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { Database } from '../../../db'
import { cloudComputers as computers } from '../../../db/schema'
import {
  type Application,
  type AppRelease,
  appHost,
  customDomain,
  promote,
} from '../../../lib/application-contract'
import { openEnv, redactLog } from '../../../lib/application-env'
import { docker } from '../../../lib/harness-docker'
import { appScheduler } from './application-scheduler.service'
import {
  containerSpecs,
  parseComputeHost,
  releaseContainer,
} from '../../compute/services/compute-capacity'
import { seedContainer } from '../../storage/services/workspace-seed.service'

type Target = {
  id: string
  workspaceId: string
  userId: string
  generation: number
  app: Application
}
const exec = promisify(execFile)
const spec = containerSpecs.application

// Docker's init forwards SIGUSR2 to this supervisor only. A coordinator can
// keep it alive after a successful DB renewal, never through probe traffic.
// The child never receives a worker token, a DB connection or a control port.
const supervisor = `
  const timer=setTimeout(()=>process.exit(124),22000)
  process.on('SIGUSR2',()=>timer.refresh())
  const {spawn}=require('node:child_process')
  spawn(process.execPath,['/opt/application.mjs',process.argv[1]],{stdio:'inherit'})
    .once('exit',code=>process.exit(code??1))
`
async function readLogs(cid: string, values: Record<string, string>) {
  try {
    const { stdout, stderr } = await exec('docker', ['logs', '--timestamps', '--tail', '80', cid], {
      timeout: 4000,
      maxBuffer: 1048576,
    })
    return redactLog(stdout + stderr, values)
  } catch {
    return '[shadow] Log capture unavailable'
  }
}
const health =
  "import http.client,sys,os;os.stat('/tmp/built');c=http.client.HTTPConnection('127.0.0.1',8080,timeout=2);c.request('HEAD','/',headers={'Host':sys.argv[1]});sys.exit(int(c.getresponse().status>=500))"

async function launch(
  db: Database,
  image: string,
  label: string,
  target: Target,
  node: string,
  values: Record<string, string>,
  started: (cid: string) => void,
) {
  const cid = await docker(
    'run',
    '--pull=never',
    '-d',
    '--init',
    '--name',
    'shadow-app-' + target.id + '-' + target.generation + (node === 'local' ? '' : '-' + node),
    '--label',
    'shadow.app.zone=' + label,
    '--label',
    'shadow.app.supervisor=1',
    '--label',
    'shadow.app.id=' + target.id,
    '--label',
    'shadow.app.generation=' + target.generation,
    '--user',
    '1000:1000',
    '--network=none',
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--cpus',
    String(spec.cpu),
    '--memory',
    spec.memoryMiB + 'm',
    '--memory-swap',
    spec.memoryMiB + 'm',
    '--pids-limit',
    '128',
    '--log-driver',
    'local',
    '--log-opt',
    'max-size=1m',
    '--log-opt',
    'max-file=2',
    '--tmpfs',
    '/tmp:rw,nosuid,nodev,noexec,size=64m,mode=1777',
    '--tmpfs',
    '/work:rw,nosuid,nodev,size=384m,uid=1000,gid=1000,mode=0700',
    '--entrypoint',
    'node',
    image,
    '-e',
    supervisor,
    '/work/' + target.app.entry,
  )
  try {
    started(cid)
    await seedContainer(db, { ...target, revision: target.app.revision }, cid)
    // Deliver secrets through stdin. They never become Docker config, command arguments or workspace files.
    const config = exec(
      'docker',
      [
        'exec',
        '-i',
        cid,
        'python3',
        '-I',
        '-c',
        `import sys,os
os.umask(0o077)
with open('/tmp/config','xb') as f: f.write(sys.stdin.buffer.read())
open('/tmp/ready','xb').close()`,
      ],
      { timeout: 10000 },
    )
    if (!config.child.stdin) throw Error('Missing configuration pipe')
    await Promise.all([config, pipeline([Buffer.from(JSON.stringify(values))], config.child.stdin)])
    return cid
  } catch (e) {
    await docker('rm', '-f', cid).catch(() => {})
    throw e
  }
}

export function applicationHost(
  db: Database,
  zone: string,
  image: string,
  users: Set<string>,
  slots: number,
  node = 'local',
  peers = new Map<string, number>(),
) {
  if (!zone || (slots > 0 && !/^sha256:[0-9a-f]{64}$/.test(image)))
    throw Error('Missing zone or immutable app image')
  const scheduler = appScheduler(db, node, zone, users, slots)
  const label = createHash('sha256')
    .update(zone + '@' + node)
    .digest('hex')
  const pending = new Map<string, number>()
  const inflight = new Map<string, number>()
  let total = 0
  const failures = new Map<string, number>()
  // A request selects the exact generation committed by PostgreSQL. During a
  // rolling switch both generations are addressable, even while the UPDATE
  // acknowledgement is in flight over a slow link.
  const live = new Map<string, string>()
  const guests = new Map<string, { cid: string; after: number }>()
  async function renew() {
    const before = performance.now()
    const grants = await scheduler.renew()
    const targets = grants.flatMap(({ id, generation }) => {
      const box = guests.get(id + ':' + generation)
      return box && performance.now() > box.after ? [box.cid] : []
    })
    // Never issue an old renewal after a stalled database round trip.
    if (targets.length && performance.now() - before < 3000)
      await docker('kill', '--signal=SIGUSR2', ...targets).catch(() => {})
  }
  async function reconcile() {
    if (slots === 0) return
    const machine = parseComputeHost(
      await docker('info', '--format', '{{.ID}} {{.NCPU}} {{.MemTotal}}'),
    )
    const running = await docker(
      'ps',
      '-a',
      '--no-trunc',
      '--filter',
      'label=shadow.app.zone=' + label,
      '--format',
      '{{.ID}} {{.Label "shadow.app.id"}} {{.Label "shadow.app.generation"}} {{.State}} {{.Label "shadow.app.supervisor"}}',
    )
    // Never renew when Docker is unavailable. Bound renewal during long snapshot restores.
    const present: string[] = []
    for (const line of running.split('\n')) {
      const [cid, id, g, state, managed] = line.split(' ')
      if (!cid || !id || !g || !/^[0-9a-f]{64}$/.test(cid)) continue
      const key = id + ':' + g
      present.push(key)
      if (state === 'running' && managed === '1' && guests.get(key)?.cid !== cid)
        guests.set(key, { cid, after: performance.now() + 1000 })
    }
    for (const key of guests.keys()) if (!present.includes(key)) guests.delete(key)
    await scheduler.forgetMissing(present)
    await renew()
    const rows = await scheduler.claim(machine)
    const deadline = Date.now() + 90000
    const pulse = setInterval(() => {
      if (Date.now() < deadline) void renew().catch(() => console.error('App renewal failed'))
    }, 8000)
    try {
      const containers = new Map<string, { cid: string; running: boolean }>()
      const keep = new Set<string>()
      for (const line of running.split('\n').filter(Boolean)) {
        const [cid, id, g, state] = line.split(' ')
        if (cid && id && g && /^[0-9a-f]{64}$/.test(cid))
          containers.set(id + ':' + g, { cid, running: state === 'running' })
      }
      let surge = containers.size > slots
      let available = Math.max(0, slots + 1 - containers.size)
      async function sync(row: (typeof rows)[number]) {
        const { id, workspaceId, userId, app, appGeneration: g, appActive: active } = row
        if (!app || !workspaceId) return
        const guard = and(scheduler.owned, eq(computers.id, id), eq(computers.appGeneration, g))
        const logs = [...row.appLogs]
        const save = async (generation: number, output: string) => {
          if (!output) return
          const prev = logs.findIndex((log) => log.generation === generation)
          if (prev >= 0 && logs[prev]?.output === output) return
          if (prev >= 0) logs.splice(prev, 1)
          logs.unshift({ generation, output, updatedAt: new Date().toISOString() })
          logs.splice(3)
          await db.update(computers).set({ appLogs: logs }).where(guard)
        }
        async function probe(version: AppRelease, overlap: boolean) {
          const key = id + ':' + version.generation
          const serving = version.generation === active?.generation
          const box = serving ? row.appActiveEnv : row.appEnv
          let values: Record<string, string>
          try {
            values = openEnv(id, box)
          } catch {
            await save(version.generation, '[shadow] Runtime environment unavailable')
            return 'error'
          }
          const found = containers.get(key)
          if (!found && (available <= 0 || (overlap && surge))) return 'waiting'
          if (!(await scheduler.admit(machine, id, version.generation))) return 'waiting'
          if (!found) {
            available--
            if (overlap) surge = true
            if (!failures.has(key)) failures.set(key, Date.now())
            try {
              await launch(
                db,
                image,
                label,
                {
                  id,
                  userId,
                  workspaceId: workspaceId!,
                  generation: version.generation,
                  app: version,
                },
                node,
                values,
                (cid) => guests.set(key, { cid, after: performance.now() + 1000 }),
              )
              return 'starting'
            } catch {
              await save(version.generation, '[shadow] Container start or workspace restore failed')
              return 'error'
            }
          }
          const { cid } = found
          const output = await readLogs(cid, values)
          await save(version.generation, output)
          if (
            !found.running ||
            (await docker('inspect', '--format', '{{.Image}}', cid).catch(() => '')) !== image
          )
            return 'error'
          const healthy = await docker(
            'exec',
            cid,
            'python3',
            '-I',
            '-c',
            health,
            version.domain,
          ).then(
            () => true,
            () => false,
          )
          if (!healthy) {
            if (!failures.has(key)) failures.set(key, Date.now())
            if (Date.now() - failures.get(key)! > (serving ? 30000 : 240000)) {
              await save(version.generation, output + '\n[shadow] Readiness timed out')
              return 'error'
            }
            keep.add(cid)
            return 'starting'
          }
          failures.delete(key)
          keep.add(cid)
          live.set(key, cid)
          const [ok] = await db
            .update(computers)
            .set({
              appHeartbeat: sql`clock_timestamp()`,
              appActive: version,
              appActiveEnv: box,
              ...(g === version.generation ? { appFailed: null } : {}),
              appHistory: promote(active, row.appHistory, version),
            })
            .where(guard)
            .returning({ id: computers.id })
          if (!ok) return 'waiting'
          return 'ready'
        }
        if (active) {
          const state = await probe(active, false)
          if (state !== 'ready') {
            if (state === 'error') {
              await db.update(computers).set({ appHeartbeat: null }).where(guard)
              const key = id + ':' + active.generation
              if (!failures.has(key)) failures.set(key, Date.now())
              if (
                (g === active.generation || row.appFailed === g) &&
                Date.now() - failures.get(key)! >= 30000
              )
                await scheduler.release(id)
            }
            if (g === active.generation || row.appFailed === g) return
          }
          if (active.generation === g) return
          if (row.appFailed === g) return
        }
        const state = await probe({ ...app, generation: g }, !!active)
        if (state === 'error') {
          await db.update(computers).set({ appFailed: g }).where(guard)
          if (!active) await scheduler.release(id)
        }
      }
      // Limit concurrent Docker probes and restores. Never clean up after a partial pass.
      for (let i = 0; i < rows.length; i += 6) {
        const results = await Promise.allSettled(rows.slice(i, i + 6).map(sync))
        const failed = results.find((r) => r.status === 'rejected')
        if (failed?.status === 'rejected') throw failed.reason
      }
      // Close admission before checking active streams. A delayed SELECT can
      // re-resolve the pointer, but it cannot start an exec in a retiring box.
      for (const [version, cid] of live) if (!keep.has(cid)) live.delete(version)
      for (const [version, { cid }] of containers) {
        if (keep.has(cid) || inflight.has(cid)) continue
        const [id, g] = version.split(':')
        if (!id || !z.string().uuid().safeParse(id).success || !Number.isSafeInteger(Number(g)))
          continue
        if (await scheduler.replaced(id)) continue
        if (await docker('rm', '-f', cid).catch(() => '')) {
          guests.delete(version)
          await releaseContainer(db, scheduler.token, id, Number(g))
        }
      }
      for (const key of failures.keys())
        if (
          !rows.some(
            (r) =>
              r.id + ':' + r.appGeneration === key || r.id + ':' + r.appActive?.generation === key,
          )
        )
          failures.delete(key)
    } finally {
      clearInterval(pulse)
    }
  }
  const server = createServer(async (req, res) => {
    const reject = (status: number) => {
      if (!res.headersSent) res.writeHead(status).end()
      else res.destroy()
    }
    try {
      const host = req.headers.host?.toLowerCase().split(':')[0]
      const ask = host === '127.0.0.1' && req.url?.startsWith('/_allow?')
      const domain = ask ? new URL(req.url!, 'http://localhost').searchParams.get('domain') : host
      if (!domain) return reject(404)
      const key = domain.slice(4, 40)
      const managed = z.string().uuid().safeParse(key).success && appHost(key, zone) === domain
      if (!managed) {
        try {
          if (customDomain(domain, zone) !== domain) return reject(404)
        } catch {
          return reject(404)
        }
      }
      const lookup = () =>
        db
          .select({
            id: computers.id,
            node: computers.appNode,
            token: computers.appToken,
            active: computers.appActive,
          })
          .from(computers)
          .where(
            and(
              managed
                ? eq(computers.id, key)
                : and(
                    eq(computers.appAlias, domain),
                    sql`${computers.appAliasUntil}>clock_timestamp()`,
                  ),
              isNotNull(computers.app),
              sql`${computers.appUntil}>clock_timestamp() and ${computers.appHeartbeat}>clock_timestamp()-interval '30 seconds'`,
            ),
          )
      let [route] = await lookup()
      if (
        slots > 0 &&
        route?.active &&
        route.node === node &&
        route.token === scheduler.token &&
        !live.has(route.id + ':' + route.active.generation)
      ) {
        // No bytes have been forwarded, so one fresh read is safe for any HTTP method.
        const [current] = await lookup()
        route = current
      }
      if (!route?.active || route.active.domain !== appHost(route.id, zone) || !route.node)
        return reject(404)
      const id = route.id
      const local = live.get(id + ':' + route.active.generation)
      const remote = slots === 0 || route.node !== node
      const port = peers.get(route.node)
      if (remote && (!port || req.headers['x-shadow-hop'])) return reject(503)
      if (!remote && (route.token !== scheduler.token || !local)) return reject(503)
      if (ask) return res.writeHead(200).end()
      const target = { id, cid: local ?? '', app: route.active }
      if (
        !req.url?.startsWith('/') ||
        !['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(req.method ?? '')
      )
        return reject(400)
      // Route through container loopback without publishing a Docker port or giving apps egress.
      if (res.destroyed) return
      const count = pending.get(target.id) ?? 0
      if (count >= 16 || total >= 64) return reject(503)
      pending.set(target.id, count + 1)
      total++
      res.once('close', () => {
        total--
        const remaining = (pending.get(target.id) ?? 1) - 1
        if (remaining) pending.set(target.id, remaining)
        else pending.delete(target.id)
      })
      if (remote) {
        const forward = request(
          {
            host: '127.0.0.1',
            port,
            method: req.method,
            path: req.url,
            headers: { ...req.headers, host: domain, 'x-shadow-hop': '1', connection: 'close' },
          },
          (response) => {
            res.writeHead(response.statusCode ?? 502, response.headers)
            response.on('error', () => reject(502)).pipe(res)
          },
        )
        forward.setTimeout(65000, () => forward.destroy())
        forward.on('error', () => reject(502))
        res.once('close', () => forward.destroy())
        req.on('error', () => forward.destroy()).pipe(forward)
        return
      }
      inflight.set(target.cid, (inflight.get(target.cid) ?? 0) + 1)
      res.once('close', () => {
        const left = (inflight.get(target.cid) ?? 1) - 1
        if (left) inflight.set(target.cid, left)
        else inflight.delete(target.cid)
      })
      const proc = spawn(
        'docker',
        ['exec', '-i', target.cid, 'python3', '-I', '/opt/bridge.py', 'tcp', '8080'],
        { stdio: ['pipe', 'pipe', 'ignore'], timeout: 60000 },
      )
      const pipe = Duplex.fromWeb({
        readable: Readable.toWeb(proc.stdout),
        writable: Writable.toWeb(proc.stdin),
      })
      pipe.on('error', () => reject(502))
      const headers = {
        ...req.headers,
        host: domain,
        connection: 'close',
        'x-forwarded-proto': 'https',
      }
      for (const key of [
        'x-shadow-hop',
        'upgrade',
        'transfer-encoding',
        'proxy-authorization',
        'proxy-connection',
        'keep-alive',
        'te',
        'trailer',
        'expect',
      ])
        delete (headers as Record<string, unknown>)[key]
      const upstream = request(
        { method: req.method, path: req.url, headers, createConnection: () => pipe },
        (response) => {
          const outgoing = { ...response.headers }
          for (const name of [
            'connection',
            'transfer-encoding',
            'keep-alive',
            'upgrade',
            'trailer',
            'alt-svc',
            'strict-transport-security',
            'clear-site-data',
          ])
            delete outgoing[name]
          if (outgoing['set-cookie'])
            outgoing['set-cookie'] = outgoing['set-cookie'].filter(
              (cookie) => !/(?:^|;)\s*domain\s*=/i.test(cookie),
            )
          try {
            res.writeHead(response.statusCode ?? 502, outgoing)
          } catch {
            response.destroy()
            return reject(502)
          }
          response.on('error', () => reject(502)).pipe(res)
        },
      )
      upstream.on('error', () => reject(502))
      proc.once('error', () => reject(502))
      res.on('close', () => {
        upstream.destroy()
        proc.kill()
      })
      req.on('error', () => upstream.destroy()).pipe(upstream)
    } catch {
      reject(503)
    }
  })
  return { server, reconcile, renew }
}
