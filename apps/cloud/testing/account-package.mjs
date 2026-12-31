// Exercise just the production package. No client checkout, tsx transform or development server.
import assert from 'node:assert/strict'
import { verifyUpgrade } from './account-upgrade.mjs'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const env = process.env
assert.ok(process.argv[2], 'Provide the staged account server directory')
const cwd = resolve(process.argv[2])
const require = createRequire(join(cwd, 'platform-api.js'))
const postgres = require('postgres')
const { Client } = require('minio')
assert.equal(env.NODE_ENV, 'test')
assert.equal(env.SHADOW_TEST_OBJECT_STORE, '1')
const database = new URL(env.DATABASE_URL)
assert.equal(database.hostname, '127.0.0.1')
assert.equal(database.search, '')
assert.equal(env.MINIO_ENDPOINT, '127.0.0.1')
if (env.REDIS_URL) assert.equal(new URL(env.REDIS_URL).hostname, '127.0.0.1')
const control = postgres(database.href, { max: 1 })
const id = randomBytes(10).toString('hex')
const name = 'account_smoke_' + id
database.pathname = '/' + name
const buckets = ['workspace-' + id, 'creative-' + id, 'media-' + id]
const storage = new Client({
  endPoint: env.MINIO_ENDPOINT,
  port: Number(env.MINIO_PORT),
  accessKey: env.MINIO_ACCESS_KEY,
  secretKey: env.MINIO_SECRET_KEY,
  useSSL: false,
})
const probes = [createServer(), createServer()]
await Promise.all(
  probes.map(async (probe) => {
    probe.listen(0, '127.0.0.1')
    await once(probe, 'listening')
  }),
)
const [port, secondPort] = probes.map((probe) => probe.address().port)
await Promise.all(probes.map((probe) => new Promise((resolve) => probe.close(resolve))))
const origin = 'http://127.0.0.1:' + port
const childEnv = {
  NODE_ENV: 'production',
  ADMIN_EMAIL: 'operator-' + id + '@example.invalid',
  ADMIN_PASSWORD: randomBytes(24).toString('hex'),
  MIGRATIONS_DIR: join(cwd, 'migrations'),
  DATABASE_URL: database.href,
  REDIS_URL: env.REDIS_URL ?? '',
  JWT_SECRET: randomBytes(48).toString('hex'),
  MINIO_ENDPOINT: env.MINIO_ENDPOINT,
  MINIO_PORT: env.MINIO_PORT,
  MINIO_ACCESS_KEY: env.MINIO_ACCESS_KEY,
  MINIO_SECRET_KEY: env.MINIO_SECRET_KEY,
  MINIO_BUCKET: buckets[2],
  SHADOW_ACCOUNT_ORIGIN: origin,
  SHADOW_API_PORT: String(port),
  SHADOW_ACCOUNT_BIND: '127.0.0.1',
  SHADOW_WORKSPACE_BUCKET: buckets[0],
  SHADOW_CREATIVE_BUCKET: buckets[1],
  SHADOW_SCHEDULER: 'external',
}
function start(file, settings = childEnv) {
  const child = spawn(process.execPath, [file], {
    cwd,
    env: settings,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const exit = once(child, 'close')
  let ready = false
  let log = ''
  for (const source of [child.stdout, child.stderr])
    source.on('data', (bytes) => {
      log = (log + bytes.toString()).slice(-8192)
    })
  return {
    async ready(text) {
      for (let i = 0; i < 300 && child.exitCode === null; i++) {
        if (log.includes(text)) {
          ready = true
          return
        }
        await delay(100)
      }
      const reason =
        log.match(
          /Platform startup failed [a-zA-Z]+ [a-zA-Z0-9_]+|ERR_MODULE_NOT_FOUND|SyntaxError|ReferenceError/,
        )?.[0] ?? 'no readiness signal'
      throw Error(file + ' did not start, ' + reason)
    },
    async rejected(code) {
      const timer = setTimeout(() => child.kill('SIGKILL'), 10000)
      try {
        assert.deepEqual(await exit, [1, null])
        assert.equal(log.includes(code), true, 'Expected startup rejection ' + code)
        assert.equal(log.includes('service ready'), false)
      } finally {
        clearTimeout(timer)
      }
    },
    async stop() {
      child.kill('SIGTERM')
      const timer = setTimeout(() => child.kill('SIGKILL'), 10000)
      try {
        const [code, signal] = await exit
        if (ready)
          assert.deepEqual([code, signal], [0, null], file + ' shutdown ' + (signal || code))
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
async function call(
  path,
  cookie = '',
  body,
  expected = 200,
  origin = childEnv.SHADOW_ACCOUNT_ORIGIN,
) {
  const result = await fetch(origin + path, {
    method: body ? 'POST' : 'GET',
    headers: { cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  })
  assert.equal(result.status, expected, path + ' status ' + result.status)
  const data = await result.json()
  return { data, cookie: result.headers.get('set-cookie')?.split(';')[0] }
}
const business = '/api/v1/business'
async function verifyCreative(entry, operatorCookie) {
  const { verifyCreatorProject } = await import('./creator-project.mjs')
  // Use only the ephemeral resources created for this run. Importing the
  // approved entry here keeps the production artifact independent of Studio.
  Object.assign(env, {
    DATABASE_URL: database.href,
    NINOID_TEST_DATABASE_URL: database.href,
    NINOID_S3_ENDPOINT: 'http://127.0.0.1:' + env.MINIO_PORT,
    NINOID_S3_BUCKET: buckets[1],
    NINOID_S3_ACCESS_KEY_ID: env.MINIO_ACCESS_KEY,
    NINOID_S3_SECRET_ACCESS_KEY: env.MINIO_SECRET_KEY,
  })
  const { createApplication } = await import(pathToFileURL(resolve(entry)).href)
  const app = await createApplication({
    publicOrigin: origin,
    databaseUrl: database.href,
    authSecret: randomBytes(48).toString('hex'),
  })
  try {
    await app.ready()
    await verifyCreatorProject(app, origin, operatorCookie)
  } finally {
    await app.close()
  }
}

async function run() {
  const credentials = { email: id + '@example.invalid', password: randomBytes(22).toString('hex') }
  const api = start('platform-api.js')
  const replica = start('platform-api.js', {
    ...childEnv,
    SHADOW_API_PORT: String(secondPort),
    SHADOW_ACCOUNT_ORIGIN: 'http://127.0.0.1:' + secondPort,
  })
  let cookie, accountId, operatorId
  try {
    await Promise.all([api, replica].map((proc) => proc.ready('Ninoid account service ready')))
    const replicaStatus = await fetch('http://127.0.0.1:' + secondPort + '/health', {
      signal: AbortSignal.timeout(5000),
    })
    assert.equal((await replicaStatus.json()).status, 'ok')
    const connection = postgres(database.href, { max: 1 })
    try {
      const [ops] = await connection`select count(*)::int n from users where is_admin`
      assert.equal(ops.n, 1)
      const [migrations] =
        await connection`select count(*)=count(distinct created_at) as unique_history from drizzle.__drizzle_migrations`
      assert.equal(migrations.unique_history, true)
    } finally {
      await connection.end()
    }
    assert.equal((await call('/health')).data.status, 'ok')
    await call(business + '/wallet', '', undefined, 401)
    const initial = await call('/api/auth/sign-in/email', '', {
      email: childEnv.ADMIN_EMAIL,
      password: childEnv.ADMIN_PASSWORD,
    })
    operatorId = initial.data.user.id
    assert.ok(initial.cookie && operatorId)
    await call(business + '/admin/stats', initial.cookie)
    const signup = await call('/api/auth/sign-up/email', '', {
      ...credentials,
      name: 'Test account',
    })
    cookie = signup.cookie
    accountId = signup.data.user.id
    assert.ok(cookie && accountId)
    assert.deepEqual(Object.keys(signup.data), ['user'])
    for (const path of [
      '/friends',
      '/membership/me',
      '/orders',
      '/wallet',
      '/rewards/points',
      '/mailbox',
    ])
      await call(business + path, cookie)
    await call(business + '/admin/stats', cookie, undefined, 403)
    if (env.SHADOW_TEST_CREATIVE_ENTRY)
      await verifyCreative(env.SHADOW_TEST_CREATIVE_ENTRY, initial.cookie)
    console.log(
      'Production package migrated a fresh database, authorized an account and enforced admin scope',
    )
  } finally {
    await Promise.all([api.stop(), replica.stop()])
  }
  // A stale bootstrap secret must never turn an existing account into an operator.
  childEnv.ADMIN_EMAIL = credentials.email
  childEnv.ADMIN_PASSWORD = randomBytes(24).toString('hex')
  const scheduler = start('entrypoints/scheduler.js')
  try {
    await scheduler.ready('Ninoid scheduler ready')
    const restarted = start('platform-api.js')
    try {
      await restarted.ready('Ninoid account service ready')
      assert.equal((await call('/api/v1/session', cookie)).data.user.id, accountId)
      await call('/api/auth/sign-out', cookie, {})
      await call(business + '/wallet', cookie, undefined, 401)
      const again = await call('/api/auth/sign-in/email', '', credentials)
      assert.equal(again.data.user.id, accountId)
      assert.notEqual(accountId, operatorId)
      await call(business + '/admin/stats', again.cookie, undefined, 403)
      if (process.argv[3]) {
        const other = 'http://127.0.0.1:' + secondPort
        const full = start(resolve(process.argv[3]), {
          ...childEnv,
          CORS_ORIGIN: other,
          SHADOW_ACCOUNT_ORIGIN: other,
          HOST: '127.0.0.1',
          PORT: String(secondPort),
        })
        try {
          await full.ready('Shadow Server running')
          const both = [origin, other]
          for (const path of [
            '/api/v1/session',
            business + '/friends',
            business + '/wallet',
            business + '/membership/me',
            business + '/orders',
          ]) {
            const [current, alternate] = await Promise.all(
              both.map((site) => call(path, again.cookie, undefined, 200, site)),
            )
            assert.deepEqual(alternate.data, current.data, path)
          }
          await call(business + '/admin/stats', again.cookie, undefined, 403, other)
          await call('/api/auth/sign-out', again.cookie, {}, 200, other)
          for (const site of both)
            await call(business + '/wallet', again.cookie, undefined, 401, site)
          console.log(
            'Verified both API processes share account records and revoke the same device session',
          )
        } finally {
          await full.stop()
        }
      }
    } finally {
      await restarted.stop()
    }
  } finally {
    await scheduler.stop()
  }
  if (process.argv[3]) {
    const standalone = start(join(resolve(process.argv[3]), '..', 'entrypoints/scheduler.js'))
    try {
      await standalone.ready('Ninoid scheduler ready')
    } finally {
      await standalone.stop()
    }
  }
  console.log(
    'Verified repeat startup, session continuity, revocation, reauthentication and graceful shutdown',
  )
}

try {
  await control.unsafe('CREATE DATABASE ' + name)
  try {
    const untracked = postgres(database.href, { max: 1 })
    try {
      await untracked`create table users (id integer primary key)`
      await untracked`insert into users values (7)`
      await start('platform-api.js').rejected('DATABASE_HISTORY_REQUIRED')
      assert.equal((await untracked`select id from users`)[0].id, 7)
      await untracked`drop table users`
    } finally {
      await untracked.end()
    }
    await run()
    await verifyUpgrade({ control, require, url: database.href, env: childEnv, start, call })
    // This is the disposable database created above. Never alter the caller's schema.
    const disposable = postgres(database.href, { max: 1 })
    try {
      // Validate each key independently, restoring it before the next check.
      await disposable`alter table wallets drop constraint wallets_user_id_key`
      await start('platform-api.js').rejected('DATABASE_UNIQUE_KEYS_MISSING')
      await disposable`alter table wallets add constraint wallets_user_id_key unique (user_id)`
      await disposable`alter table wallet_transactions drop constraint wallet_transactions_reference_unique`
      await start('platform-api.js').rejected('DATABASE_UNIQUE_KEYS_MISSING')
      await disposable`alter table wallet_transactions add constraint wallet_transactions_reference_unique unique (wallet_id, type, reference_type, reference_id)`
      await disposable`drop index commerce_idempotency_keys_unique`
      await start('platform-api.js').rejected('DATABASE_UNIQUE_KEYS_MISSING')
      await disposable`create unique index commerce_idempotency_keys_unique on commerce_idempotency_keys (actor_user_id, key, action)`
      await disposable`alter table wallet_transactions disable trigger queue_wallet_receipt_on_post`
    } finally {
      await disposable.end()
    }
    await start('platform-api.js').rejected('DATABASE_TRIGGERS_MISSING')
    console.log(
      'Verified concurrent migration and rejection of missing wallet, ledger and idempotency keys and a disabled receipt trigger',
    )
  } finally {
    await control.unsafe('DROP DATABASE ' + name)
    for (const bucket of buckets)
      if (await storage.bucketExists(bucket)) {
        if (env.SHADOW_TEST_CREATIVE_ENTRY) {
          const objects = []
          for await (const object of storage.listObjectsV2(bucket, '', true))
            objects.push(object.name)
          if (objects.length) await storage.removeObjects(bucket, objects)
        }
        await storage.removeBucket(bucket)
      }
  }
} finally {
  await control.end()
}
