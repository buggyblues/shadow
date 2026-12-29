import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { get } from 'node:http'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const server = new URL('../../../apps/server/', import.meta.url)
const { WebSocket } = createRequire(server)('ws')
const docker = (...args) =>
  execFileSync('docker', args, { encoding: 'utf8', timeout: 15000 }).trim()
async function availablePort() {
  const socket = createServer()
  socket.listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const { port } = socket.address()
  await new Promise((resolve) => socket.close(resolve))
  return String(port)
}
function image(tag) {
  const id = docker('image', 'inspect', '--format', '{{.Id}}', tag)
  assert.match(id, /^sha256:[0-9a-f]{64}$/)
  return id
}

// Only this short-lived, unprivileged test relay sees the two Compose networks.
// No credentials, volumes, or Docker sockets are mounted into it or into guests.
const relay = String.raw`
  const net=require('node:net')
  for(const [port,host] of [[5432,'db'],[9000,'objects']]){
    net.createServer(client=>{
      const target=net.connect(port,host)
      client.on('error',()=>target.destroy()).on('close',()=>target.destroy())
      target.on('error',()=>client.destroy()).on('close',()=>client.destroy())
      client.pipe(target).pipe(client)
    }).listen(port,'0.0.0.0')
  }
  setTimeout(()=>process.exit(0), 600000).unref()
`

async function withLocalStorage(project, accountImage, fn) {
  const cid = docker(
    'run',
    '--rm',
    '-d',
    '--pull=never',
    '--network',
    project + '_web',
    '--read-only',
    '--user',
    '1000:1000',
    '--cap-drop=ALL',
    '--security-opt',
    'no-new-privileges:true',
    '--publish',
    '127.0.0.1::5432',
    '--publish',
    '127.0.0.1::9000',
    '--entrypoint',
    'node',
    accountImage,
    '-e',
    relay,
  )
  assert.match(cid, /^[a-f0-9]{64}$/)
  try {
    docker('network', 'connect', project + '_storage', cid)
    const port = (number) => {
      const addr = docker('port', cid, number + '/tcp')
      assert.match(addr, /^127\.0\.0\.1:[0-9]+$/)
      return addr.split(':')[1]
    }
    await fn(port(5432), port(9000))
  } finally {
    if (docker('ps', '-q', '--filter', 'id=' + cid)) docker('stop', '--time', '1', cid)
  }
}

// One test run owns these local supervisors. Shut them down before the test relay.
const jobs = []
function start(name, env) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/' + name + '.ts'], {
    cwd: fileURLToPath(server),
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let recent = ''
  child.stderr.on('data', (chunk) => {
    recent = (recent + chunk.toString()).slice(-3500)
  })
  jobs.push({
    name,
    child,
    diagnostic: () =>
      recent
        .split('\n')
        .filter(
          (s) =>
            /^(?:[A-Za-z]+Error|Error|Harness supervisor|Application reconciliation|Sandbox worker| +at )/.test(
              s,
            ) && !s.includes('://'),
        )
        .slice(0, 5)
        .join('\n'),
  })
}
function checkWorkers() {
  for (const { name, child, diagnostic } of jobs) {
    if (child.exitCode !== null || child.signalCode)
      throw Error(name + ' exited early ' + diagnostic())
  }
}
async function shutdown() {
  await Promise.all(
    jobs.splice(0).map(async ({ child }) => {
      if (child.exitCode !== null || child.signalCode) return
      const timer = setTimeout(() => child.kill('SIGKILL'), 12000)
      try {
        const end = once(child, 'exit')
        child.kill('SIGTERM')
        await end
      } finally {
        clearTimeout(timer)
      }
    }),
  )
}

async function until(label, read, ready, ms = 55000, interval = 650) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    checkWorkers()
    const result = await read()
    if (ready(result)) return result
    await delay(interval)
  }
  throw Error('Timed out waiting for ' + label)
}

async function verifyHarness(owner) {
  const key = randomUUID()
  const h = await owner.createHosting('QA-' + key.slice(0, 8), 'probe', key)
  const id = h.hostingId
  const get = () => owner.getHosting(id)
  try {
    const r = await owner.controlHosting(
      id,
      { action: 'start', generation: h.generation },
      randomUUID(),
    )
    const active = await until('Harness lease', get, (view) => view.ready)
    assert.equal(active.observedGeneration, r.generation)
    assert.equal(active.observedRevision, r.revision)
    await assert.rejects(
      owner.controlHosting(id, { action: 'stop', generation: h.generation }, randomUUID()),
      { status: 409 },
    )
  } finally {
    const info = await get()
    if (info.desired !== 'stopped')
      await owner.controlHosting(id, { action: 'stop', generation: info.generation }, randomUUID())
    await until('Harness stop', get, (view) => view.status === 'stopped')
  }
  console.log('Harness Worker lease, observed revision, stale control rejection and stop passed')
}

async function verifyAccess(owner, peer, id, accessPort, work, revision) {
  const link = async (mode) => {
    const ticket = await owner.createComputerAccess(id, { mode })
    assert.equal(ticket.url, 'ws://127.0.0.1:' + accessPort + '/access')
    const ws = new WebSocket(ticket.url, ['binary', ticket.protocol], { handshakeTimeout: 5000 })
    ws.on('error', () => {})
    await once(ws, 'open', { signal: AbortSignal.timeout(10000) })
    return ws
  }
  await assert.rejects(peer.createComputerAccess(id, { mode: 'terminal' }), { status: 403 })
  const files = await link('files')
  const rpc = async (data) => {
    const reply = once(files, 'message', { signal: AbortSignal.timeout(15000) })
    files.send(JSON.stringify(data))
    return JSON.parse((await reply)[0].toString())
  }
  let terminal
  const expected = work.size + ' bytes'
  try {
    const result = await rpc({ op: 'read', path: 'result.txt' })
    assert.equal(Buffer.from(result.data, 'base64').toString(), expected)
    terminal = await link('terminal')
    let output = ''
    terminal.on('message', (data) => {
      output += data.toString()
    })
    terminal.send(JSON.stringify({ cols: 76, rows: 28 }))
    terminal.send(
      JSON.stringify({ input: 'cp result.txt terminal.txt && stty size && cat terminal.txt\n' }),
    )
    await until(
      'terminal reads Python output',
      () => output,
      (s) => s.includes('28 76') && s.includes(expected),
      15000,
    )
    assert.equal(
      Buffer.from((await rpc({ op: 'read', path: 'terminal.txt' })).data, 'base64').toString(),
      expected,
    )
    const sync = await rpc({ op: 'sync' })
    assert.deepEqual(sync.conflicts, [])
    assert.equal(sync.revision, revision + 1)
    assert.equal((await rpc({ op: 'sync' })).revision, sync.revision)
    const restored = await owner.downloadSandboxFile(
      work.workspaceId,
      sync.revision,
      'terminal.txt',
    )
    assert.equal(await restored.text(), expected)
    console.log('File manager, PTY, shared data, RustFS sync and repeat sync passed', sync.revision)
    return sync.revision
  } finally {
    files.close()
    terminal?.close()
  }
}

function browse(port, domain) {
  assert.match(domain, /^app-[a-z0-9-]+\.ninoid-app\.test$/)
  return new Promise((resolve, reject) => {
    const req = get(
      { hostname: '127.0.0.1', port, path: '/verify', headers: { Host: domain }, timeout: 10000 },
      (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          text += chunk
        })
        res.on('error', reject)
        res.on('end', () => resolve({ status: res.statusCode, text }))
      },
    )
    req.on('timeout', () => req.destroy(Error('App origin timed out')))
    req.on('error', reject)
  })
}

async function verifyApp(owner, peer, id, appPort, work, revision, view) {
  let generation = 0
  let domain
  const page = async (receipt, version) => {
    generation = receipt.generation
    domain ??= receipt.app.domain
    assert.equal(receipt.app.domain, domain)
    const live = await until(
      'app release ' + generation,
      view,
      (v) => v.app?.failed || (v.app?.ready && v.app.active?.generation === generation),
    )
    assert.equal(live.app.failed, false)
    assert.equal(live.app.active.revision, receipt.app.revision)
    assert.deepEqual(await browse(appPort, domain), {
      status: 200,
      text: version + ' ' + work.size + ' bytes',
    })
  }
  await assert.rejects(peer.getComputerAppLogs(id), { status: 403 })
  for (const version of ['first', 'second']) {
    const js =
      "const text=require('fs').readFileSync('/work/terminal.txt','utf8'); console.log('started " +
      version +
      "');require('http').createServer((q,s)=>s.end('" +
      version +
      " '+text)).listen(8080,'127.0.0.1')"
    const next = await owner.uploadSandboxFile(
      work.workspaceId,
      revision,
      'server.js',
      new TextEncoder().encode(js).buffer,
    )
    assert.equal(next.revision, ++revision)
    const release = await owner.publishComputerApp(id, generation, revision, 'server.js')
    await assert.rejects(owner.publishComputerApp(id, generation, revision, 'server.js'), {
      status: 409,
    })
    await page(release, version)
    console.log('Application serving ' + version + ' version on loopback', revision)
  }
  await until(
    'application logs',
    () => owner.getComputerAppLogs(id),
    (value) => value.logs.some((v) => v.output.includes('started second')),
  )
  await page(await owner.rollbackComputerApp(id, generation, 1), 'first')
  console.log('Application logs, rolling releases and rollback passed')
  return domain
}

async function verifyComputer(owner, peer, work, revision, accessPort, appPort) {
  const spec = { cpu: 1, memoryMiB: 1536, diskMiB: 512, idleMinutes: 1 }
  const input = { workspaceId: work.workspaceId, launch: true, spec }
  const key = randomUUID()
  const computer = await owner.createManagedComputer(input, key)
  const id = computer.id
  const view = async () => (await owner.getComputerControl()).computers.find((w) => w.id === id)
  const command = (action, generation) => owner.controlManagedComputer(id, { action, generation })
  const ready = () => until('workstation readiness', view, (r) => r.runtime?.ready)
  let domain
  try {
    assert.equal((await owner.createManagedComputer(input, key)).id, id)
    const machine = await ready()
    assert.deepEqual(machine.runtime.spec, spec)
    assert.equal(machine.workspace.revision, revision)
    const next = await verifyAccess(owner, peer, id, accessPort, work, revision)
    const idle = await until(
      'automatic idle sleep',
      view,
      (r) => r.runtime?.desired === 'sleeping' && r.runtime.status === 'stopped',
      95000,
      2500,
    )
    await assert.rejects(command('wake', machine.runtime.generation), { status: 409 })
    await command('wake', idle.runtime.generation)
    const awake = await ready()
    assert.equal(awake.workspace.revision, next)
    const after = await owner.downloadSandboxFile(work.workspaceId, next, 'terminal.txt')
    assert.equal(await after.text(), work.size + ' bytes')
    await command('stop', awake.runtime.generation)
    await until('stop before publishing', view, (w) => w.runtime.status === 'stopped')
    console.log('Automatic idle sleep, stale generation rejection, wake and stop passed')
    domain = await verifyApp(owner, peer, id, appPort, work, next, view)
  } finally {
    const state = await view()
    if (state?.app) {
      await owner.unpublishComputerApp(id, state.appGeneration)
      await until(
        'app container retirement',
        () => docker('ps', '-aq', '--filter', 'label=shadow.app.id=' + id),
        (s) => s === '',
      )
      if (domain) assert.notEqual((await browse(appPort, domain)).status, 200)
    }
    if (state?.runtime) {
      const control = await until(
        'runtime commands enabled',
        view,
        (w) => w.runtime.status !== 'draining',
      )
      if (control.runtime.status !== 'stopped') await command('stop', control.runtime.generation)
      const stopped = await until('runtime stop', view, (w) => w.runtime.status === 'stopped')
      await command('destroy', stopped.runtime.generation)
      assert.equal(await view(), undefined)
      assert.ok((await owner.getSandboxWorkspace(work.workspaceId)).revision >= revision)
    }
  }
  console.log('Application retired, machine destroyed and independent workspace retained')
}

export async function runWorkers({
  project,
  local,
  owner,
  peer,
  actor,
  second,
  work,
  reload,
  verifyLocalExecution,
  accountImage,
}) {
  assert.equal(owner.origin, 'https://api.ninoid.test:18443')
  assert.equal(peer.origin, owner.origin)
  assert.equal(process.env.NINOID_LOCAL_WORKERS, '1')
  const { PATH, HOME, TMPDIR, DOCKER_HOST, DOCKER_CONFIG } = process.env
  assert.ok(DOCKER_HOST?.startsWith('unix:///') && !process.env.DOCKER_CONTEXT)
  const daemon = docker('info', '--format', '{{.ID}}')
  assert.ok(daemon)
  const [accessPort, appPort] = await Promise.all([availablePort(), availablePort()])
  assert.notEqual(accessPort, appPort)
  const opts = {
    SHADOW_WORKSPACE_USERS: second,
    SHADOW_SANDBOX_USERS: actor,
    SHADOW_SANDBOX_CODE_USERS: actor,
    SHADOW_HARNESS_USERS: actor,
    SHADOW_HARNESS_RELEASES: JSON.stringify([
      {
        releaseId: 'probe',
        harnessId: 'shadow-probe',
        harnessVersion: '1.0.0',
        sdkVersion: 'probe-1',
        imageId: image(process.env.NINOID_LOCAL_HARNESS_IMAGE ?? 'shadow-harness:probe'),
      },
    ]),
    SHADOW_ACCESS_USERS: actor,
    SHADOW_ACCESS_ROUTES: JSON.stringify({ [daemon]: 'ws://127.0.0.1:' + accessPort + '/access' }),
    SHADOW_APP_USERS: actor,
    SHADOW_APP_DOMAIN: 'ninoid-app.test',
  }
  const workers = {
    PATH,
    HOME,
    TMPDIR,
    DOCKER_HOST,
    DOCKER_CONFIG,
    ...opts,
    MINIO_ENDPOINT: '127.0.0.1',
    MINIO_ACCESS_KEY: local.OBJECT_KEY,
    MINIO_SECRET_KEY: local.OBJECT_SECRET,
    MINIO_USE_SSL: 'false',
    SHADOW_WORKSPACE_BUCKET: 'ninoid-workspaces',
    JWT_SECRET: local.ACCOUNT_SECRET,
    SHADOW_SANDBOX_IMAGE: image(process.env.NINOID_LOCAL_SANDBOX_IMAGE ?? 'shadow-sandbox:runtime'),
    SHADOW_ACCESS_IMAGE: image(
      process.env.NINOID_LOCAL_ACCESS_IMAGE ?? 'shadow-computer-access:local',
    ),
    SHADOW_ACCESS_PORT: accessPort,
    SHADOW_APP_IMAGE: image(process.env.NINOID_LOCAL_APP_IMAGE ?? 'shadow-application:local'),
    SHADOW_APP_NODE: 'local',
    SHADOW_APP_PORT: appPort,
  }
  await reload(opts)
  const view = await owner.getComputerControl()
  for (const cap of ['canLaunch', 'canPublish', 'canAccess', 'canRunCode', 'canHost'])
    assert.equal(view[cap], true, cap)
  assert.equal(view.canAgent, false)
  await assert.rejects(peer.getComputerControl(), { status: 403 })
  await assert.rejects(peer.listHostings(), { status: 403 })
  await assert.rejects(
    peer.submitSandboxJob({ task: 'node', input: 'console.log(1)' }, randomUUID()),
    { status: 403 },
  )
  console.log('Independent local grants and denials passed')
  await withLocalStorage(project, accountImage, async (pg, objects) => {
    const env = {
      ...workers,
      DATABASE_URL:
        'postgresql://ninoid:' +
        encodeURIComponent(local.DB_PASSWORD) +
        '@127.0.0.1:' +
        pg +
        '/ninoid',
      MINIO_PORT: objects,
    }
    try {
      start('sandbox-worker', env)
      const { elapsed, revision } = await verifyLocalExecution(owner, work)
      console.log(
        'Node/Python, job deduplication, artifacts, logs and RustFS write-back passed',
        elapsed,
        revision,
      )
      start('harness-supervisor', env)
      await verifyHarness(owner)
      start('computer-access', env)
      start('application-host', env)
      await verifyComputer(owner, peer, work, revision, accessPort, appPort)
      checkWorkers()
    } catch (e) {
      for (const { name, diagnostic } of jobs) if (diagnostic()) console.error(name, diagnostic())
      throw e
    } finally {
      await shutdown()
    }
  })
}
