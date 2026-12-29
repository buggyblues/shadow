import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { request } from 'node:https'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { ShadowPlatformClient } from '../../../packages/sdk/dist/platform-browser.js'
import { verifyWorkspace, verifyLocalExecution } from './workspace-services.mjs'

const {
  NINOID_LOCAL_ROOT: cwd,
  NINOID_LOCAL_PROJECT: project,
  NINOID_LOCAL_PYTHON: python,
  DOCKER_HOST,
  DOCKER_CONTEXT,
} = process.env
assert.ok(cwd)
const compose = cwd + '/compose.yaml'
assert.ok(!DOCKER_CONTEXT, 'Unset DOCKER_CONTEXT for this local-only check')
assert.match(project ?? '', /^ninoid-(?:test|[0-9]+)(?:-[a-z0-9]+)*$/)
assert.ok(DOCKER_HOST?.startsWith('unix:///'))
const local = parseEnv(readFileSync(cwd + '/.env', 'utf8'))
const TAG = local.TAG
assert.match(TAG ?? '', /^(?:release-[a-f0-9]{12}|local)$/)
assert.equal(local.API_HOST, 'api.ninoid.test:18443')
assert.equal(local.HTTPS_BIND, '127.0.0.1:18443')
assert.equal(local.TLS_OPTION, 'local_certs')
const origin = 'https://' + local.API_HOST
const ca = readFileSync(cwd + '/local-ca.pem')
const manifest = readFileSync(compose, 'utf8')
const service = manifest.match(/^  (accounts(?:-[ab])?):$/m)?.[1]
assert.ok(service)
const prefix = [
  '-p',
  project,
  '--project-directory',
  cwd,
  '--env-file',
  cwd + '/.env',
  '-f',
  compose,
]
const cli = process.env.NINOID_LOCAL_COMPOSE_CLI === 'docker-compose' ? 'docker-compose' : 'docker'
const run = (args, env = {}) =>
  execFileSync(cli, [...(cli === 'docker' ? ['compose'] : []), ...prefix, ...args], {
    cwd,
    env: { ...process.env, COMPOSE_REMOVE_ORPHANS: 'false', ...env },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  })
const original = run(['ps', '-q', service]).trim()
assert.match(original, /^[0-9a-f]{12,64}$/)
const config = JSON.parse(run(['config', '--format', 'json'])).services
const baseline = config[service].environment
assert.equal(
  config.gateway.ports.find((port) => Number(port.published) === 18443)?.host_ip,
  '127.0.0.1',
)
assert.equal(config[service].image, 'ninoid-accounts:' + TAG)
assert.ok(baseline.DATABASE_URL === 'postgresql://ninoid:' + local.DB_PASSWORD + '@db:5432/ninoid')
assert.equal(baseline.MINIO_ENDPOINT, 'objects')
const current = JSON.parse(
  execFileSync('docker', ['inspect', '--format', '{{json .Config}}', original], {
    encoding: 'utf8',
  }),
)
assert.equal(current.Labels['com.docker.compose.project'], project)
assert.equal(current.Labels['com.docker.compose.service'], service)
assert.equal(current.Image, config[service].image)
for (const key of [
  'DATABASE_URL',
  'MINIO_ENDPOINT',
  'MINIO_ACCESS_KEY',
  'MINIO_SECRET_KEY',
  'JWT_SECRET',
  'SHADOW_ACCOUNT_ORIGIN',
  'SHADOW_WORKSPACE_BUCKET',
]) {
  assert.ok(
    baseline[key] && current.Env.includes(key + '=' + baseline[key]),
    'Local account configuration differs for ' + key,
  )
}
assert.equal(baseline.SHADOW_ACCOUNT_ORIGIN, origin)
assert.equal(baseline.SHADOW_WORKSPACE_BUCKET, 'ninoid-workspaces')
assert.ok(
  baseline.JWT_SECRET === local.ACCOUNT_SECRET &&
    baseline.MINIO_ACCESS_KEY === local.OBJECT_KEY &&
    baseline.MINIO_SECRET_KEY === local.OBJECT_SECRET,
)
const accountImage = execFileSync('docker', ['inspect', '--format', '{{.Image}}', original], {
  encoding: 'utf8',
}).trim()
assert.match(accountImage, /^sha256:[a-f0-9]{64}$/)
assert.equal(
  execFileSync('docker', ['image', 'inspect', '--format', '{{.Id}}', current.Image], {
    encoding: 'utf8',
  }).trim(),
  accountImage,
)
const fields = [
  'SHADOW_WORKSPACE_USERS',
  'SHADOW_SANDBOX_USERS',
  'SHADOW_SANDBOX_CODE_USERS',
  'SHADOW_HARNESS_USERS',
  'SHADOW_ACCESS_USERS',
  'SHADOW_APP_USERS',
]
for (const field of fields)
  assert.ok(
    !baseline[field] && !current.Env.some((v) => v.startsWith(field + '=') && v !== field + '='),
    'Use an isolated local stack with no pre-existing grants',
  )

function device() {
  let cookie = ''
  return new ShadowPlatformClient(origin, async (value, opts) => {
    const u = new URL(value)
    assert.equal(u.origin, origin)
    return new Promise((resolve, reject) => {
      const payload = opts.body instanceof ArrayBuffer ? Buffer.from(opts.body) : opts.body
      const length = payload == null ? {} : { 'Content-Length': String(Buffer.byteLength(payload)) }
      const req = request(
        {
          hostname: '127.0.0.1',
          port: 18443,
          servername: u.hostname,
          ca,
          path: u.pathname + u.search,
          method: opts.method,
          timeout: 30000,
          headers: {
            ...opts.headers,
            ...length,
            Host: local.API_HOST,
            ...(cookie ? { cookie } : {}),
          },
        },
        (res) => {
          const token = res.headers['set-cookie']?.find((c) =>
            c.startsWith('__Host-shadow-session-token='),
          )
          if (token) cookie = token.split(';')[0]
          const data = []
          res.on('data', (b) => data.push(b))
          res.on('error', reject)
          res.on('end', () =>
            resolve(
              new Response(res.statusCode === 204 ? null : Buffer.concat(data), {
                status: res.statusCode,
                headers: res.headers,
              }),
            ),
          )
        },
      )
      req.on('timeout', () => req.destroy(Error('Local service timeout')))
      req.on('error', reject)
      req.end(payload)
    })
  })
}

const owner = device(),
  peer = device()
const reload = async (grants = {}) => {
  run(
    ['up', '--no-deps', '-d', '--pull', 'never', '--wait', '--wait-timeout', '90', service],
    grants,
  )
  for (let i = 0; i < 20; i++) {
    try {
      if ((await owner.me()).id) return
    } catch {}
    await delay(400)
  }
  throw Error('Account service did not recover')
}
const id = randomUUID()
const credentials = () => ({
  name: 'Storage QA',
  email: randomUUID() + '@example.test',
  password: randomUUID(),
})
const primary = credentials()
const signedIn = []
let changed = false
const denied = { status: 403 }
try {
  for (const client of [owner, peer]) {
    await client.signUp(client === owner ? primary : credentials())
    signedIn.push(client)
    await assert.rejects(client.getSandboxUsage(), denied)
  }
  const actor = (await owner.me()).id,
    second = (await peer.me()).id
  const quota = 3 * 1024 * 1024
  changed = true
  await reload({
    SHADOW_WORKSPACE_USERS: actor + ',' + second,
    SHADOW_WORKSPACE_QUOTA_BYTES: String(quota),
  })
  const work = await verifyWorkspace(owner, peer, actor, 'QA-' + id, 2 * 1024 * 1024 + 17)
  assert.equal(work.peerStatus, 404)
  const before = await owner.getSandboxUsage()
  assert.equal(before.quota, quota)
  const overflow = new ArrayBuffer(quota - before.bytes + 1)
  await assert.rejects(
    owner.uploadSandboxFile(work.workspaceId, work.revision, 'too-big.bin', overflow),
    { status: 413, code: 'limit' },
  )
  assert.deepEqual(await owner.getSandboxUsage(), before)
  assert.equal((await owner.getSandboxWorkspace(work.workspaceId)).revision, work.revision)
  if (python) {
    const response = execFileSync(
      python,
      ['-B', fileURLToPath(new URL('./local-workspace.py', import.meta.url))],
      {
        input: JSON.stringify({ ...primary, root: cwd, actor, workspaceId: work.workspaceId }),
        encoding: 'utf8',
        timeout: 90000,
        stdio: ['pipe', 'pipe', 'inherit'],
      },
    )
    const result = JSON.parse(response)
    const mirror = await owner.getSandboxWorkspace(result.workspaceId)
    assert.equal(mirror.revision, 4)
    assert.deepEqual(mirror.objects, [
      { name: result.path, binary: true, sha256: result.sha256, bytes: work.size },
    ])
    console.log(
      'Python and TypeScript cookie sessions, streamed binary round trip and cross-workspace deduplication passed',
    )
  }
  await assert.rejects(owner.getComputerControl(), denied)
  await assert.rejects(owner.listHostings(), denied)
  await assert.rejects(
    owner.submitSandboxJob({ task: 'text-stats', input: 'test' }, randomUUID()),
    denied,
  )
  console.log(
    'Storage isolation, integrity, revision conflicts, restore, quota limit and deduplication passed',
    work.bytes,
  )
  if (process.env.NINOID_LOCAL_WORKERS === '1') {
    const { runWorkers } = await import('./local-workers.mjs')
    await runWorkers({
      accountImage,
      project,
      local,
      owner,
      peer,
      actor,
      second,
      work,
      reload,
      verifyLocalExecution,
    })
  }
} finally {
  try {
    if (changed) await reload()
  } finally {
    await Promise.all(
      signedIn.map(async (client) => {
        try {
          await assert.rejects(client.getSandboxUsage(), denied)
        } finally {
          await client.signOut()
        }
        assert.equal(await client.session(), null)
      }),
    )
  }
  console.log('Local grants and sessions revoked')
}
