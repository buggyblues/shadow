// Dedicated worker process for the same-host Compose deployment. Run it under
// the operator account, never inside the public web or accounts container.
import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { resolve } from 'node:path'
import { parseEnv } from 'node:util'

process.umask(0o077)
const [site, image] = process.argv.slice(2)
if (!site || !/^sha256:[a-f0-9]{64}$/.test(image)) throw Error('Expected site root and image ID')
function restricted(file) {
  const path = resolve(site, file)
  const info = lstatSync(path)
  if (info.uid !== process.getuid() || !info.isFile() || info.mode & 0o077)
    throw Error('Unsafe site file')
  return readFileSync(path, 'utf8')
}
const env = parseEnv(restricted('.env'))
const users = restricted('ops-data/desktop-users').trim().split(',')
if (users.some((actor) => !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(actor)))
  throw Error('Expected explicit actor IDs')
if (!env.DB_PASSWORD || !env.OBJECT_KEY || !env.OBJECT_SECRET)
  throw Error('Missing storage configuration')
function service(name) {
  const ip = execFileSync(
    'docker',
    [
      'inspect',
      '--format',
      '{{(index .NetworkSettings.Networks "ninoid_storage").IPAddress}}',
      'ninoid-' + name + '-1',
    ],
    { encoding: 'utf8', timeout: 5000 },
  ).trim()
  if (!isIPv4(ip)) throw Error('Storage network unavailable')
  return ip
}
Object.assign(process.env, {
  DATABASE_URL:
    'postgresql://ninoid:' +
    encodeURIComponent(env.DB_PASSWORD) +
    '@' +
    service('db') +
    ':5432/ninoid',
  MINIO_ENDPOINT: service('objects'),
  MINIO_ACCESS_KEY: env.OBJECT_KEY,
  MINIO_SECRET_KEY: env.OBJECT_SECRET,
  MINIO_PORT: '9000',
  MINIO_REGION: 'us-east-1',
  SHADOW_WORKSPACE_BUCKET: 'ninoid-workspaces',
  SHADOW_ACCESS_USERS: users.join(','),
  SHADOW_ACCESS_IMAGE: image,
  SHADOW_ACCESS_SOCKET: resolve(site, 'access-wire/access.sock'),
  SHADOW_HOST_CPU: '2',
  SHADOW_HOST_DISK_MIB: '512',
  SHADOW_HOST_MEMORY_MIB: '1536',
  SHADOW_ACCESS_SLOTS: '1',
  NODE_ENV: 'production',
})
await import('./apps/server/scripts/access/worker.mjs')
