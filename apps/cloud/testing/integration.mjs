// Run only in an explicitly configured isolated test environment. RustFS
// objects are always under the unique bucket created by this process.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const { Client } = createRequire(new URL('../../../apps/server/package.json', import.meta.url))(
  'minio',
)
const env = process.env,
  stage = env.SHADOW_TEST_CREATIVE
if (
  !stage ||
  !env.DATABASE_URL ||
  env.SHADOW_TEST_RUSTFS !== '1' ||
  !env.MINIO_ENDPOINT ||
  !env.MINIO_ACCESS_KEY ||
  !env.MINIO_SECRET_KEY
)
  throw Error('Provide the dedicated test schema, stage and private test object store')
const bucket = 'creative-test-suite-' + randomUUID()
const workspaceBucket = 'hosted-test-suite-' + randomUUID()
const pluginArtifacts = env.SHADOW_TEST_PLUGIN_ARTIFACTS
if (pluginArtifacts) {
  const expected = readFileSync(resolve(stage, 'distribution/catalog/releases.lock.json'))
  if (!expected.equals(readFileSync(resolve(pluginArtifacts, 'releases.lock.json'))))
    throw Error('Test plugin archives must match the prepared release')
}
const tls = env.MINIO_USE_SSL === 'true',
  port = Number(env.MINIO_PORT ?? 9000)
const rust = new Client({
  accessKey: env.MINIO_ACCESS_KEY,
  secretKey: env.MINIO_SECRET_KEY,
  endPoint: env.MINIO_ENDPOINT,
  port,
  useSSL: tls,
})
await rust.makeBucket(bucket)
const created = [bucket]
try {
  await rust.makeBucket(workspaceBucket)
  created.push(workspaceBucket)
  const filters = process.argv.slice(2)
  const suite = filters[0] === '--suite'
  const child = spawn(
    suite ? process.execPath : resolve(stage, 'node_modules/.bin/vitest'),
    suite
      ? [fileURLToPath(new URL('./cloud-suite.mjs', import.meta.url)), ...filters.slice(1)]
      : [
          'run',
          ...(filters.length ? filters : ['packages/platform']),
          '--maxWorkers=2',
          '--hookTimeout=200000',
          '--testTimeout=180000',
        ],
    {
      cwd: stage,
      stdio: 'inherit',
      env: {
        PATH: env.PATH,
        HOME: env.HOME,
        TMPDIR: env.TMPDIR,
        npm_config_cache: resolve(stage, '.test-npm'),
        npm_config_offline: 'true',
        NO_COLOR: '1',
        FORCE_COLOR: '0',
        JWT_SECRET: randomUUID() + randomUUID(),
        NINOID_TEST_DATABASE_URL: env.DATABASE_URL,
        NINOID_TEST_TARGET: 'cloud',
        NINOID_S3_ENDPOINT: (tls ? 'https://' : 'http://') + env.MINIO_ENDPOINT + ':' + port,
        NINOID_S3_REGION: 'us-east-1',
        NINOID_S3_ACCESS_KEY_ID: env.MINIO_ACCESS_KEY,
        NINOID_S3_SECRET_ACCESS_KEY: env.MINIO_SECRET_KEY,
        NINOID_S3_FORCE_PATH_STYLE: 'true',
        NINOID_S3_BUCKET: bucket,
        NINOID_TEST_WORKSPACE_BUCKET: workspaceBucket,
        NINOID_TEST_STUDIO_DIST: env.SHADOW_STUDIO_DIST,
        NINOID_TEST_COMMUNITY_DIST:
          env.SHADOW_COMMUNITY_DIST || resolve(stage, 'apps/studio/hub/dist'),
        ...(pluginArtifacts
          ? {
              NINOID_PLUGIN_ARTIFACTS: resolve(pluginArtifacts),
              NINOID_CHECK_PINNED_RELEASES: '1',
              NINOID_EXTRACTION_REALM: 'platform',
            }
          : {}),
        NINOID_TEST_ACCOUNT_SERVICE: fileURLToPath(
          new URL('../../../apps/server/__tests__/fixtures/account-service.ts', import.meta.url),
        ),
      },
    },
  )
  process.exitCode = (await once(child, 'close'))[0] ?? 1
} finally {
  await Promise.all(
    created.map(async (name) => {
      try {
        for await (const obj of rust.listObjectsV2(name, '', true))
          if (obj.name) await rust.removeObject(name, obj.name)
        await rust.removeBucket(name)
      } catch (error) {
        console.error('Cleanup failed for the isolated test bucket', name)
        throw error
      }
    }),
  )
}
