// Dedicated, ephemeral browser fixture. Only the surrounding IM shell uses test data.

import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { drizzle } from 'drizzle-orm/postgres-js'
import { Hono } from 'hono'
import postgres from 'postgres'
import * as schema from '../../src/db/schema'
import { dockerSandboxRunner } from '../../src/lib/docker-sandbox-runner'
import { docker } from '../../src/lib/harness-docker'
import { workspaceClient } from '../../src/lib/workspace-objects'
import { applicationHost } from '../../src/modules/applications/services/application-host.service'
import { processJob } from '../../src/modules/compute/services/sandbox-job.service'
import { accessGateway } from '../../src/ws/computer-access.gateway'
import { installComputeOwners } from './compute-owners'
import { installWorkspaceAccounting } from './workspace-accounting'

const env = process.env
if (
  env.SHADOW_TEST_BROWSER !== '1' ||
  !env.DATABASE_URL ||
  !env.SHADOW_TEST_ACCESS ||
  !env.SHADOW_TEST_APP ||
  !env.SHADOW_TEST_IMAGE ||
  env.SHADOW_TEST_RUSTFS !== '1'
)
  throw Error('Configure isolated browser test environment')
env.JWT_SECRET = randomUUID() + randomUUID()
const id = randomUUID(),
  bucket = 'shadow-preview-' + id
const ns = 'browser_' + id.replaceAll('-', '')
const account = {
  id,
  username: 'test',
  displayName: 'Studio',
  email: 'studio@example.test',
  membership: { isMember: true, capabilities: [], status: 'active' },
}
Object.assign(env, {
  SHADOW_SANDBOX_USERS: id,
  SHADOW_SANDBOX_CODE_USERS: id,
  SHADOW_ACCESS_USERS: id,
  SHADOW_HARNESS_USERS: id,
  SHADOW_AGENT_RELEASE: 'offline',
  SHADOW_HARNESS_RELEASES: JSON.stringify([
    {
      releaseId: 'offline',
      harnessId: 'ninoid-deepseek',
      harnessVersion: '0.3.0-rc.4',
      sdkVersion: '0.1.41',
      imageId: 'sha256:' + 'b'.repeat(64),
    },
  ]),
  SHADOW_WORKSPACE_BUCKET: bucket,
  SHADOW_APP_DOMAIN: ns.replace('_', '-') + '.test',
  SHADOW_APP_USERS: id,
})
const { deviceToken, withDevices } = await import('./compute-auth')
const { createApplicationSessionHandler } = await import(
  '../../src/modules/applications/routes/application-session.handler'
)
const { createComputerControlHandler } = await import(
  '../../src/modules/compute/routes/computer-control.handler'
)
const { createSandboxWorkspaceHandler } = await import(
  '../../src/modules/storage/routes/sandbox-workspace.handler'
)
const { createSandboxJobHandler } = await import(
  '../../src/modules/compute/routes/sandbox-job.handler'
)
const client = postgres(env.DATABASE_URL, { connection: { search_path: ns }, onnotice: () => {} })
const db = drizzle(client, { schema })
const storage = workspaceClient()
const daemon = await docker('info', '--format', '{{.ID}}')
const runner = await dockerSandboxRunner(env.SHADOW_TEST_IMAGE)
const gateway = accessGateway(db, daemon, env.SHADOW_TEST_ACCESS, new Set([id]), 2)
const host = applicationHost(db, env.SHADOW_APP_DOMAIN!, env.SHADOW_TEST_APP, new Set([id]), 1)
let done = false
const close = () => {
  done = true
}
process.stdin.resume()
process.stdin.on('end', close)
process.on('SIGTERM', close)
process.on('SIGINT', close)
try {
  await storage.makeBucket(bucket)
  await client.unsafe('create schema ' + ns)
  await installComputeOwners(client, id)
  for (const table of [
    'cloud_computers',
    'cloud_agent_turns',
    'cloud_agent_triggers',
    'cloud_application_sessions',
    'channels',
    'members',
    'servers',
    'messages',
    'channel_members',
    'cloud_workstations',
    'cloud_computer_drives',
    'cloud_drive_plans',
    'cloud_compute_allocations',
    'cloud_access_nodes',
    'cloud_access_tickets',
    'cloud_hostings',
    'cloud_harness_leases',
    'cloud_harness_nodes',
    'cloud_studio_hostings',
    'cloud_harness_checkpoints',
    'cloud_hosting_revisions',
    'sandbox_snapshots',
    'cloud_sandbox_jobs',
  ])
    await client.unsafe(
      'create table ' + ns + '.' + table + ' (like public.' + table + ' including all)',
    )
  await installWorkspaceAccounting(client)
  gateway.server.listen(0, '127.0.0.1')
  await once(gateway.server, 'listening')
  const addr = gateway.server.address()
  if (!addr || typeof addr === 'string') throw Error('Gateway unavailable')
  env.SHADOW_ACCESS_ROUTES = JSON.stringify({ [daemon]: 'ws://127.0.0.1:' + addr.port + '/access' })
  const api = new Hono()
  api.route('/api/cloud/applications', createApplicationSessionHandler(db))
  api.route('/api/cloud/computers', withDevices(db, createComputerControlHandler(db)))
  api.route('/api/cloud/sandbox-workspaces', withDevices(db, createSandboxWorkspaceHandler(db)))
  api.route('/api/cloud/sandbox-jobs', withDevices(db, createSandboxJobHandler(db)))
  api.get('/api/auth/me', (c) => c.json(account))
  api.get('/api/*', (c) => c.json([]))
  api.use(
    '/app/*',
    serveStatic({ root: '../web/dist', rewriteRequestPath: (path) => path.slice(4) }),
  )
  api.get('/app/*', serveStatic({ path: '../web/dist/index.html' }))
  const server = serve({ fetch: api.fetch, hostname: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const local = server.address()
  if (!local || typeof local === 'string') throw Error('Browser fixture unavailable')
  // Pass the short-lived test account over the process pipe only.
  process.stdout.write(
    JSON.stringify({
      origin: 'http://127.0.0.1:' + local.port,
      token: deviceToken(id),
    }) + '\n',
  )
  try {
    while (!done) {
      await Promise.all([host.reconcile(), processJob(db, runner)])
      await delay(500)
    }
  } finally {
    server.close()
    if ('closeAllConnections' in server) server.closeAllConnections()
  }
} finally {
  gateway.close()
  await delay(350)
  await client`delete from cloud_computers`.catch(() => {})
  await host.reconcile().catch(() => {})
  await client.unsafe('drop schema if exists ' + ns + ' cascade')
  await client.end()
  for await (const object of storage.listObjectsV2(bucket, '', true))
    if (object.name) await storage.removeObject(bucket, object.name)
  await storage.removeBucket(bucket)
}
