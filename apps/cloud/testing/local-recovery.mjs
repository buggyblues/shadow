// Run from the Shadow checkout after building @shadowob/sdk. This suite creates
// its own disposable PostgreSQL and RustFS. It never joins a deployed stack.
// DOCKER_HOST=unix:///... NINOID_LOCAL_WORKERS=1 node apps/cloud/testing/local-recovery.mjs
import assert from 'node:assert/strict'
import { execFileSync, fork, spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { ShadowPlatformClient } from '../../../packages/sdk/dist/platform-browser.js'

const cwd = fileURLToPath(new URL('../../../apps/server/', import.meta.url))
const fromServer = createRequire(new URL('../../../apps/server/package.json', import.meta.url))
const { WebSocket } = fromServer('ws')
const postgres = fromServer('postgres')
const { PATH, HOME, TMPDIR, DOCKER_HOST, DOCKER_CONFIG } = process.env
assert.equal(process.env.NINOID_LOCAL_WORKERS, '1', 'Opt in to isolated local Docker execution')
assert.ok(process.platform !== 'win32' && !process.env.DOCKER_CONTEXT)
assert.ok(
  DOCKER_HOST?.startsWith('unix:///') &&
    statSync(fileURLToPath(DOCKER_HOST.replace('unix:', 'file:'))).isSocket(),
  'Select an existing local Unix Docker socket',
)

const run = 'shadow-recovery-' + randomBytes(8).toString('hex')
const dockerEnv = { PATH, HOME, TMPDIR, DOCKER_HOST, DOCKER_CONFIG }
function docker(args, env = {}) {
  return execFileSync('docker', args, {
    env: { ...dockerEnv, ...env },
    encoding: 'utf8',
    timeout: 20000,
  }).trim()
}
function image(tag) {
  const id = docker(['image', 'inspect', '--format', '{{.Id}}', tag])
  assert.match(id, /^sha256:[a-f0-9]{64}$/)
  return id
}
const guest = image(process.env.NINOID_LOCAL_ACCESS_IMAGE || 'shadow-computer-access:local')
const database = image(process.env.NINOID_LOCAL_POSTGRES_IMAGE || 'postgres:18.6-alpine')
const storage = image(process.env.NINOID_LOCAL_RUSTFS_IMAGE || 'rustfs/rustfs:latest')
const owned = new Set()
const children = new Set()
const sockets = new Set()
const nodes = new Map()
const interrupted = new AbortController()
for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => interrupted.abort())

async function verifyCua() {
  const assets = new URL('../images/computer-access/', import.meta.url)
  const { readFileSync } = await import('node:fs')
  const cid = docker([
    'run',
    '--rm',
    '-d',
    '--init',
    '--network=none',
    '--read-only',
    '--ulimit=core=0:0',
    '--user=1000:1000',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--security-opt=seccomp=' + fileURLToPath(new URL('chromium-seccomp.json', assets)),
    '--pids-limit=256',
    '--memory=1536m',
    '--cpus=1',
    '--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=128m,mode=1777',
    '--tmpfs=/work:rw,nosuid,nodev,size=512m,uid=1000,gid=1000,mode=0700',
    guest,
  ])
  owned.add(cid)
  try {
    execFileSync('docker', ['exec', '-i', cid, 'python3', '-I', '-'], {
      env: dockerEnv,
      timeout: 42000,
      input: readFileSync(new URL('verify_cua.py', assets)),
      stdio: ['pipe', 'inherit', 'inherit'],
    })
  } finally {
    docker(['rm', '-f', cid])
    owned.delete(cid)
  }
}

function startStorage(name, id, port, env, command = []) {
  // Keep both disposable services alive across gateway loss without creating
  // persistent volumes or consuming the developer's Docker image disk.
  const data =
    name === 'db'
      ? '/var/lib/postgresql:rw,nosuid,nodev,noexec,size=192m,mode=0755'
      : '/data:rw,nosuid,nodev,noexec,size=128m,mode=1777'
  const cid = docker(
    [
      'run',
      '--rm',
      '--detach',
      '--pull=never',
      '--name',
      run + '-' + name,
      '--network',
      run,
      '--tmpfs',
      data,
      '--publish',
      '127.0.0.1::' + port,
      ...Object.keys(env).flatMap((key) => ['--env', key]),
      id,
      ...command,
    ],
    env,
  )
  assert.match(cid, /^[a-f0-9]{64}$/)
  owned.add(cid)
  const address = docker(['port', cid, port + '/tcp'])
  assert.match(address, /^127\.0\.0\.1:\d+$/)
  return address.split(':')[1]
}
async function until(label, read, ready, timeout = 30000) {
  const end = Date.now() + timeout
  do {
    interrupted.signal.throwIfAborted()
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode)
        throw Error('Service stopped while waiting for ' + label)
    }
    const value = await read()
    if (ready(value)) return value
    await delay(300)
  } while (Date.now() < end)
  throw Error('Timed out waiting for ' + label)
}

async function stop(child) {
  children.delete(child)
  if (child.exitCode !== null || child.signalCode) return
  child.kill('SIGCONT')
  const stopped = once(child, 'exit')
  const timer = setTimeout(() => child.kill('SIGKILL'), 8000)
  try {
    child.kill('SIGTERM')
    await stopped
  } finally {
    clearTimeout(timer)
  }
}
async function startAPI(env) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/platform-api.ts'], {
    cwd,
    env,
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  children.add(child)
  await until(
    'local API',
    () =>
      fetch(env.SHADOW_ACCOUNT_ORIGIN + '/health', {
        redirect: 'error',
        signal: AbortSignal.timeout(1500),
      })
        .then((r) => r.ok)
        .catch(() => false),
    Boolean,
    60000,
  )
  return child
}
async function startGateway(env, daemon) {
  const child = fork(new URL('./local-recovery-node.mjs', import.meta.url), [], {
    cwd,
    env: { ...env, ...dockerEnv, SHADOW_ACCESS_IMAGE: guest, NINOID_RECOVERY_NODE: daemon },
    execArgv: ['--import', 'tsx'],
  })
  children.add(child)
  const [port] = await once(child, 'message', { signal: AbortSignal.timeout(20000) })
  assert.ok(Number.isSafeInteger(port) && port > 0 && port <= 65535)
  nodes.set(daemon, { child, url: 'ws://127.0.0.1:' + port + '/access' })
}
async function localPort() {
  const listener = createServer()
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const { port } = listener.address()
  await new Promise((resolve) => listener.close(resolve))
  return String(port)
}
async function setup() {
  const password = randomBytes(32).toString('hex')
  const pg = startStorage('db', database, 5432, {
    POSTGRES_PASSWORD: password,
    POSTGRES_DB: 'recovery',
  })
  const keys = {
    RUSTFS_ACCESS_KEY: randomBytes(10).toString('hex'),
    RUSTFS_SECRET_KEY: randomBytes(28).toString('hex'),
  }
  const objects = startStorage(
    'objects',
    storage,
    9000,
    { ...keys, RUSTFS_CONSOLE_ENABLE: 'false' },
    ['/data'],
  )
  await until(
    'PostgreSQL',
    () => {
      try {
        docker([
          'exec',
          run + '-db',
          'pg_isready',
          '-h',
          '127.0.0.1',
          '-U',
          'postgres',
          '-d',
          'recovery',
          '-q',
        ])
        return true
      } catch {
        return false
      }
    },
    Boolean,
  )
  await until(
    'RustFS',
    () =>
      fetch('http://127.0.0.1:' + objects + '/health', {
        redirect: 'error',
        signal: AbortSignal.timeout(1500),
      })
        .then((r) => r.ok)
        .catch(() => false),
    Boolean,
  )
  const port = await localPort()
  const origin = 'http://127.0.0.1:' + port
  const env = {
    PATH,
    HOME,
    TMPDIR,
    DATABASE_URL: 'postgresql://postgres:' + password + '@127.0.0.1:' + pg + '/recovery',
    MINIO_ENDPOINT: '127.0.0.1',
    MINIO_PORT: objects,
    MINIO_USE_SSL: 'false',
    MINIO_ACCESS_KEY: keys.RUSTFS_ACCESS_KEY,
    MINIO_SECRET_KEY: keys.RUSTFS_SECRET_KEY,
    SHADOW_WORKSPACE_BUCKET: run,
    SHADOW_CREATIVE_BUCKET: run + '-creative',
    SHADOW_ACCOUNT_ORIGIN: origin,
    SHADOW_API_PORT: port,
    JWT_SECRET: randomBytes(32).toString('hex'),
  }
  const initial = await startAPI(env)
  let cookie = ''
  const owner = new ShadowPlatformClient(origin, async (url, init) => {
    assert.equal(new URL(url).origin, origin)
    const headers = new Headers(init.headers)
    if (cookie) headers.set('Cookie', cookie)
    const response = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(10000) })
    const token = response.headers
      .getSetCookie()
      .find((c) => c.startsWith('shadow-session-token-local='))
    if (token) cookie = token.split(';')[0]
    return response
  })
  await owner.signUp({
    name: 'Recovery QA',
    email: randomUUID() + '@example.test',
    password: randomUUID(),
  })
  const actor = (await owner.me()).id
  assert.equal((await owner.getComputerControl()).canLaunch, false)
  await stop(initial)
  const grants = {
    ...env,
    SHADOW_ACCESS_USERS: actor,
    SHADOW_SANDBOX_CODE_USERS: actor,
    SHADOW_SANDBOX_USERS: actor,
  }
  await Promise.all(['a', 'b'].map((name) => startGateway(grants, run + '-' + name)))
  await startAPI({
    ...grants,
    SHADOW_ACCESS_ROUTES: JSON.stringify(
      Object.fromEntries([...nodes].map(([daemon, node]) => [daemon, node.url])),
    ),
  })
  assert.equal((await owner.me()).id, actor)
  assert.equal((await owner.getComputerControl()).canLaunch, true)
  return { owner, db: postgres(env.DATABASE_URL, { max: 1, connect_timeout: 4 }) }
}

// The gateway derives the container name from a lease. Only track guest IDs
// for leases issued by this run's database. Never enumerate or stop other guests.
async function assigned(db, id) {
  const [lease] = await db`select daemon, token, generation, expires_at > clock_timestamp() as live
    from cloud_workstations where computer_id = ${id} and phase = 'ready'`
  assert.ok(lease?.live && nodes.has(lease.daemon))
  const name =
    'shadow-access-' + createHash('sha256').update(lease.token).digest('hex').slice(0, 32)
  const [cid, imageId, network, readonly, user, work] = docker([
    'inspect',
    '--format',
    '{{.Id}} {{.Image}} {{.HostConfig.NetworkMode}} {{.HostConfig.ReadonlyRootfs}} {{.Config.User}} {{index .HostConfig.Tmpfs "/work"}}',
    name,
  ]).split(' ')
  assert.match(cid, /^[a-f0-9]{64}$/)
  assert.equal(imageId, guest)
  assert.equal(network, 'none')
  assert.equal(readonly, 'true')
  assert.equal(user, '1000:1000')
  assert.match(work, /^rw,/)
  owned.add(cid)
  return { ...nodes.get(lease.daemon), daemon: lease.daemon, cid, generation: lease.generation }
}
function running(cid) {
  return !!docker(['ps', '-q', '--filter', 'id=' + cid])
}
async function retired(cid) {
  await until(
    'guest retirement',
    () => docker(['ps', '-aq', '--filter', 'id=' + cid]),
    (s) => !s,
    12000,
  )
  owned.delete(cid)
}
function connection({ url, protocol }) {
  assert.ok([...nodes.values()].some((node) => node.url === url))
  const ws = new WebSocket(url, ['binary', protocol], { handshakeTimeout: 5000 })
  ws.on('error', () => {})
  sockets.add(ws)
  ws.once('close', () => sockets.delete(ws))
  return ws
}
async function files(owner, id, node) {
  const ticket = await owner.createComputerAccess(id, { mode: 'files' })
  assert.equal(ticket.url, node.url)
  const ws = connection(ticket)
  await once(ws, 'open', { signal: AbortSignal.timeout(8000) })
  const rpc = async (op, path, data) => {
    const response = once(ws, 'message', { signal: AbortSignal.timeout(12000) })
    ws.send(JSON.stringify({ op, path, data: data?.toString('base64') }))
    const result = JSON.parse((await response)[0].toString())
    assert.ok(!result.error, op + ' failed')
    return result
  }
  return {
    ws,
    read: async (path) => Buffer.from((await rpc('read', path)).data, 'base64'),
    write: async (path, data) => assert.deepEqual(await rpc('write', path, data), { ok: true }),
    sync: async () => {
      const result = await rpc('sync')
      assert.deepEqual(result.conflicts, [])
      return result.revision
    },
  }
}

async function recover(owner, db) {
  const spec = { cpu: 1, memoryMiB: 1536, diskMiB: 512, idleMinutes: 0 }
  const { id, workspaceId } = await owner.createManagedComputer(
    { name: 'Recovery QA', template: 'node', launch: true, spec },
    randomUUID(),
  )
  const view = async () =>
    (await owner.getComputerControl()).computers.find((item) => item.id === id)
  const ready = () => until('guest readiness', view, (v) => v?.runtime?.ready)
  const command = (action, generation) => owner.controlManagedComputer(id, { action, generation })
  const verifyStored = async (revision, path, bytes) => {
    const file = await owner.downloadSandboxFile(workspaceId, revision, path)
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes)
  }

  const first = await ready()
  assert.deepEqual(first.runtime.spec, spec)
  const start = await assigned(db, id)
  const disk = await files(owner, id, start)
  const verifyBrowser =
    process.env.NINOID_LOCAL_BROWSER === '1'
      ? (await import('../../../apps/cloud/images/computer-access/browser.test.mjs')).verifyBrowser
      : undefined
  const page = await verifyBrowser?.({ owner, id, connection, disk, docker, cid: start.cid })
  const binary = randomBytes(8192)
  await disk.write('payload.bin', binary)
  // No manual sync before sleep. A successful drain must commit the final write.
  const sleep = await command('sleep', start.generation)
  const asleep = await until(
    'sleep',
    view,
    (v) => v.runtime.status === 'stopped' && v.runtime.desired === 'sleeping',
  )
  assert.ok(asleep.workspace.revision > first.workspace.revision)
  await retired(start.cid)
  await verifyStored(asleep.workspace.revision, 'payload.bin', binary)
  await assert.rejects(command('wake', start.generation), { status: 409 })
  const wake = await command('wake', sleep.generation)
  assert.equal((await ready()).runtime.generation, wake.generation)
  const primary = await assigned(db, id)
  assert.notEqual(primary.cid, start.cid)
  const before = await files(owner, id, primary)
  if (page) assert.deepEqual(await before.read('browser.html'), page)
  assert.deepEqual(await before.read('payload.bin'), binary)
  const marker = Buffer.from('last committed change')
  await before.write('marker.txt', marker)
  const revision = await before.sync()
  await verifyStored(revision, 'marker.txt', marker)
  console.log('Sleep, final save, guest removal, wake and binary recovery passed')

  // Freeze only this test's worker. Leave its guest alive and change the
  // isolated tmpfs after the last acknowledged write. Use the real lease clock.
  assert.ok(primary.child.kill('SIGSTOP'))
  const pause = Date.now()
  docker(['exec', primary.cid, 'python3', '-c', "open('/work/marker.txt','wb').write(b'stale')"])
  // Request an old ticket late enough to distinguish fencing from the
  // ticket's own TTL, even on a slow local Docker engine.
  await until(
    'lease approaching expiry',
    () => db`select expires_at <= clock_timestamp() + interval '18 seconds' as soon
    from cloud_workstations where computer_id=${id}`,
    ([row]) => row.soon,
  )
  const ticket = await owner.createComputerAccess(id, { mode: 'files' })
  assert.equal(ticket.url, primary.url)
  await until(
    'lease transfer',
    () => db`select daemon,phase,expires_at > clock_timestamp() as live
    from cloud_workstations where computer_id=${id}`,
    ([w]) => w.daemon !== primary.daemon && w.phase === 'ready' && w.live,
    55000,
  )
  const replacement = await assigned(db, id)
  const elapsed = Date.now() - pause
  assert.notEqual(replacement.daemon, primary.daemon)
  assert.notEqual(replacement.cid, primary.cid)
  assert.equal(replacement.generation, primary.generation)
  assert.ok(running(primary.cid), 'Expected a disconnected guest at takeover')
  // Reject an unexpired capability from the lost lease, then prove that
  // the new gateway is healthy by reading through a fresh file session.
  assert.ok(Date.parse(ticket.expiresAt) > Date.now())
  const stale = connection({ ...ticket, url: replacement.url })
  await assert.rejects(once(stale, 'open', { signal: AbortSignal.timeout(8000) }), {
    code: 'ECONNRESET',
  })
  const after = await files(owner, id, replacement)
  if (page) assert.deepEqual(await after.read('browser.html'), page)
  assert.deepEqual(await after.read('payload.bin'), binary)
  assert.deepEqual(await after.read('marker.txt'), marker)
  const current = Buffer.from('committed by the replacement')
  // File-manager writes are create-only. Edit the restored file through
  // the new terminal, then observe that same disk from the file manager.
  const terminal = connection(await owner.createComputerAccess(id, { mode: 'terminal' }))
  await once(terminal, 'open', { signal: AbortSignal.timeout(8000) })
  terminal.send(JSON.stringify({ input: "printf 'committed by the replacement' > marker.txt\n" }))
  await until(
    'terminal write',
    () => after.read('marker.txt'),
    (data) => data.equals(current),
    10000,
  )
  const next = await after.sync()
  assert.equal(next, revision + 1)
  // Queue requests on the old socket while its process is still suspended.
  // On resume it must neither answer from the old disk nor publish that disk.
  let staleReplies = 0
  before.ws.on('message', () => staleReplies++)
  assert.equal(before.ws.readyState, WebSocket.OPEN)
  before.ws.send(JSON.stringify({ op: 'read', path: 'marker.txt' }))
  before.ws.send(JSON.stringify({ op: 'sync' }))
  assert.ok(primary.child.kill('SIGCONT'))
  await retired(primary.cid)
  await until(
    'old session closed',
    () => before.ws.readyState,
    (state) => state === WebSocket.CLOSED,
  )
  assert.equal(staleReplies, 0)
  assert.equal((await ready()).workspace.revision, next)
  await verifyStored(next, 'marker.txt', current)
  assert.equal(await after.sync(), next)
  console.log(
    'Real lease expiry, fresh placement, stale ticket rejection and reconnect passed',
    elapsed,
    'ms',
  )

  const stopped = await command('stop', replacement.generation)
  await until(
    'explicit stop',
    view,
    (v) => v.runtime.status === 'stopped' && v.runtime.desired === 'stopped',
  )
  await retired(replacement.cid)
  await assert.rejects(command('wake', stopped.generation), { status: 409 })
  await command('start', stopped.generation)
  assert.equal((await ready()).workspace.revision, next)
  const restarted = await assigned(db, id)
  assert.notEqual(restarted.cid, replacement.cid)
  const restored = await files(owner, id, restarted)
  assert.deepEqual(await restored.read('marker.txt'), current)
  await verifyBrowser?.({
    owner,
    id,
    connection,
    disk: restored,
    docker,
    cid: restarted.cid,
    reopen: true,
  })
  const final = await command('stop', restarted.generation)
  await until('final stop', view, (v) => {
    assert.equal(v.runtime.desired, 'stopped', `Final save failed: ${v.runtime.status}`)
    return v.runtime.status === 'stopped'
  })
  await retired(restarted.cid)
  await command('destroy', final.generation)
  assert.equal(await view(), undefined)
  await verifyStored(next, 'marker.txt', current)
  if (page) await verifyStored(next, 'browser.html', page)
  console.log('Stop, cold start, destroy and independent workspace retention passed')
}

let sql
docker(['network', 'create', run])
try {
  if (process.env.NINOID_LOCAL_BROWSER === '1') await verifyCua()
  const { owner, db } = await setup()
  sql = db
  await until(
    'two live schedulers',
    () =>
      db`select count(*)::int as count from cloud_access_nodes where expires_at > clock_timestamp()`,
    ([row]) => row.count === 2,
  )
  await recover(owner, db)
} finally {
  for (const socket of sockets) socket.terminate()
  const results = await Promise.allSettled([...children].map(stop))
  const failures = results.filter((r) => r.status === 'rejected').map((r) => r.reason)
  if (sql) await sql.end({ timeout: 3 }).catch((error) => failures.push(error))
  for (const cid of owned) {
    try {
      if (docker(['ps', '-aq', '--filter', 'id=' + cid])) docker(['rm', '-f', cid])
    } catch (error) {
      // A guest with --rm can disappear between the listing and removal.
      if (docker(['ps', '-aq', '--filter', 'id=' + cid])) failures.push(error)
    }
  }
  docker(['network', 'rm', run])
  if (failures.length) throw new AggregateError(failures, 'Local recovery cleanup failed')
}
