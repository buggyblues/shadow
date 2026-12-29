import { type ChildProcess, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { serve } from '@hono/node-server'
import { Server } from 'socket.io'
import { harnessCatalog } from '../../src/lib/harness-contract'
import { computerAgentRelease } from '../../src/lib/project-agent'
import { workspaceClient } from '../../src/lib/workspace-objects'
import { createAgentEventHandler } from '../../src/modules/agents/routes/agent-trigger.handler'
import { createHostingHandler } from '../../src/modules/agents/routes/harness-hosting.handler'
import { createComputerControlHandler } from '../../src/modules/compute/routes/computer-control.handler'
import { createSandboxJobHandler } from '../../src/modules/compute/routes/sandbox-job.handler'
import { cloudGrants } from '../../src/modules/compute/services/cloud-grants'
import type { OAuthClients } from '../../src/modules/integrations/services/platform-federation'
import { setupNotificationCenter } from '../../src/modules/notifications/realtime/notification-center'
import { createProjectServicesHandler } from '../../src/modules/projects/routes/project-services.handler'
import { createSandboxWorkspaceHandler } from '../../src/modules/storage/routes/sandbox-workspace.handler'
import { authenticateAccountSocket } from '../../src/ws'
import { accountFixture } from './account-site'
import { interactiveImage, startInteractiveComputer } from './interactive-computer'
import { freePort } from './loopback-port'
import { installProjectMessageFeatures } from './project-channels'
import { installWorkspaceAccounting } from './workspace-accounting'

export { freePort }

const untilClosed = async (child: ChildProcess) => {
  if (child.exitCode !== null || child.signalCode !== null) return
  const closed = once(child, 'close')
  child.kill('SIGTERM')
  const timer = setTimeout(() => child.kill('SIGKILL'), 15000)
  try {
    await closed
  } finally {
    clearTimeout(timer)
  }
}
export async function platformSite(
  providers?: (origin: string) => OAuthClients,
  operationsImage?: string,
) {
  const env = process.env,
    stage = env.SHADOW_TEST_CREATIVE
  if (!stage || !env.DATABASE_URL || !env.SHADOW_TEST_CADDY || env.SHADOW_TEST_RUSTFS !== '1')
    throw Error('Missing isolated creative integration environment')
  const accessImage = interactiveImage(env)
  const port = await freePort()
  const origin = 'http://127.0.0.1:' + port
  env.SHADOW_ACCOUNT_ORIGIN = origin
  const bucket = 'shadow-platform-' + randomUUID()
  const attachments = 'shadow-platform-' + randomUUID()
  const workspace = 'shadow-platform-' + randomUUID()
  const priorBucket = env.SHADOW_WORKSPACE_BUCKET
  const storage = workspaceClient()
  const tables = [
    ...(operationsImage ? ['servers', 'members', 'channel_members'] : []),
    'channels',
    'messages',
    'reactions',
    'attachments',
    'cloud_computers',
    'project_computers',
    'cloud_agent_turns',
    'cloud_agent_triggers',
    'cloud_application_sessions',
    'cloud_studio_hostings',
    'cloud_workstations',
    'cloud_computer_drives',
    'cloud_drive_plans',
    'cloud_compute_allocations',
    'cloud_access_nodes',
    'cloud_access_tickets',
    'cloud_hostings',
    'cloud_harness_leases',
    'cloud_harness_nodes',
    'cloud_harness_checkpoints',
    'cloud_hosting_revisions',
    'cloud_hosting_operations',
    'sandbox_snapshots',
    'cloud_sandbox_jobs',
  ]
  // Actual actor IDs only exist after registering the isolated accounts.
  let grants = cloudGrants('', '', '')
  const site = await accountFixture(
    origin,
    tables,
    undefined,
    providers?.(origin),
    (db, id) => grants.permissions(db, id),
    !operationsImage,
  )
  const home = await mkdtemp(resolve(tmpdir(), 'shadow-site-'))
  let creative: ChildProcess | undefined
  let ingress: ChildProcess | undefined
  const created: string[] = []
  let io: Server | undefined
  let stopNotifications: (() => Promise<void>) | undefined
  let stopAccess: (() => Promise<boolean>) | undefined
  const close = async () => {
    if (ingress) await untilClosed(ingress)
    // Keep the native runtime reachable until our workers and rooms have drained.
    const drained = await stopAccess?.().catch(
      (cause) => new Error('Isolated worker cleanup failed', { cause }),
    )
    if (creative) await untilClosed(creative)
    await stopNotifications?.()
    await io?.close()
    await rm(home, { force: true, recursive: true })
    await site.close()
    if (priorBucket === undefined) delete env.SHADOW_WORKSPACE_BUCKET
    else env.SHADOW_WORKSPACE_BUCKET = priorBucket
    for (const bucket of created) {
      for await (const object of storage.listObjectsV2(bucket, '', true))
        if (object.name) await storage.removeObject(bucket, object.name)
      await storage.removeBucket(bucket)
    }
    if (drained instanceof Error) throw drained
    if (drained === false) throw Error('The fixture worker could not drain its private rooms')
  }
  try {
    await installWorkspaceAccounting(site.client)
    await installProjectMessageFeatures(site.client)
    for (const file of [
      '0153_workload_contract.sql',
      '0154_native_profiles.sql',
      '0155_computer_private_home.sql',
    ]) {
      await site.client.unsafe(
        await readFile(new URL(`../../src/db/migrations/${file}`, import.meta.url), 'utf8'),
      )
    }
    await storage.makeBucket(bucket)
    created.push(bucket)
    await storage.makeBucket(attachments)
    created.push(attachments)
    await storage.makeBucket(workspace)
    created.push(workspace)
    env.SHADOW_WORKSPACE_BUCKET = workspace
    const second = await site.auth.register({
      email: 'team@example.test',
      displayName: 'Maya',
      password: env.SHADOW_TEST_TEAM_PASSWORD ?? randomUUID(),
    })
    const files =
      env.SHADOW_TEST_STORAGE_PASSWORD &&
      (await site.auth.register({
        email: 'storage@example.test',
        displayName: 'Fern',
        password: env.SHADOW_TEST_STORAGE_PASSWORD,
      }))
    const storageOwner = files ? files.user.id : ''
    site.app.route(
      '/api/cloud/sandbox-workspaces',
      createSandboxWorkspaceHandler(site.db, [second.user.id, storageOwner].join(',')),
    )
    const s3Scheme = env.MINIO_USE_SSL === 'true' ? 'https' : 'http'
    const s3Port = env.MINIO_PORT ? ':' + env.MINIO_PORT : ''
    const service = spawn(process.execPath, ['apps/cloud-runtime/start.ts'], {
      cwd: stage,
      stdio: ['ignore', 'pipe', 'inherit'],
      env: {
        PATH: env.PATH,
        HOME: env.HOME,
        DATABASE_URL: env.DATABASE_URL,
        NINOID_S3_ENDPOINT: `${s3Scheme}://${env.MINIO_ENDPOINT}${s3Port}`,
        NINOID_S3_ACCESS_KEY_ID: env.MINIO_ACCESS_KEY,
        NINOID_S3_SECRET_ACCESS_KEY: env.MINIO_SECRET_KEY,
        NINOID_S3_REGION: env.MINIO_REGION || 'us-east-1',
        NINOID_S3_FORCE_PATH_STYLE: 'true',
        NINOID_S3_BUCKET: bucket,
        NINOID_ATTACHMENT_BUCKET: attachments,
        NINOID_WORKSPACE_BUCKET: workspace,
        NINOID_SESSION_COOKIE: site.site.name,
        NINOID_CREATIVE_SCHEMA: site.schema,
        NINOID_CREATIVE_PORT: '0',
        NINOID_ACCOUNT_ORIGIN: origin,
        NINOID_CREATIVE_SECRET: randomUUID() + randomUUID(),
        NINOID_COMMUNITY_DIST: env.SHADOW_COMMUNITY_DIST,
        NINOID_STUDIO_DIST: env.SHADOW_STUDIO_DIST,
      },
    })
    creative = service
    const lifetime = new AbortController()
    service.once('exit', () => lifetime.abort())
    let creativePort = ''
    for await (const line of createInterface({ input: service.stdout })) {
      if (line.startsWith('Cloud runtime ready ')) {
        const endpoint = line.slice('Cloud runtime ready '.length)
        if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(endpoint))
          throw Error('Expected a private Creative listener')
        creativePort = new URL(endpoint).port
        break
      }
    }
    if (!creativePort || lifetime.signal.aborted) throw Error('Creative service did not start')
    const listener = {
      port: Number(creativePort),
      host: new URL(origin).host,
      signal: lifetime.signal,
    }
    const bindComputers = (operator?: string) => {
      if (operationsImage) {
        operator = second.user.id
        const catalog = harnessCatalog(
          JSON.stringify(
            ['first', 'second'].map((releaseId) => ({
              releaseId,
              harnessId: 'shadow-probe',
              harnessVersion: '1.0.0',
              sdkVersion: 'probe-1',
              imageId: operationsImage,
            })),
          ),
        )
        const agent = computerAgentRelease(harnessCatalog())
        site.app.route(
          '/api/cloud/events',
          createAgentEventHandler(site.db, (id) => (id === second.user.id ? agent : undefined)),
        )
        site.app.route('/api/cloud/hostings', createHostingHandler(site.db, operator, catalog))
        site.app.route('/api/cloud/sandbox-jobs', createSandboxJobHandler(site.db, operator))
      }
      grants = cloudGrants(second.user.id, operator ?? '', storageOwner)
      site.app.route(
        '/api/cloud/computers',
        createComputerControlHandler(site.db, second.user.id, operator),
      )
      return grants
    }
    if (accessImage)
      stopAccess = await startInteractiveComputer(
        site,
        second.user.id,
        accessImage,
        bindComputers,
        listener,
      )
    else bindComputers()
    site.app.route('/api/v1/project-services', createProjectServicesHandler(site.db))
    const http = serve({ fetch: site.app.fetch, port: 0, hostname: '127.0.0.1' })
    io = new Server(http)
    const sockets = io
    io.use(async (socket, next) => {
      try {
        await authenticateAccountSocket(socket, site.container)
        next()
      } catch {
        next(Error('Authentication required'))
      }
    })
    stopNotifications = await setupNotificationCenter(io, site.db)
    io.on('connection', (socket) => {
      void socket.join('session:' + socket.data.sessionId)
    })
    site.onRevoked((id) => sockets.to('session:' + id).disconnectSockets(true))
    if (!http.listening) await once(http, 'listening')
    const address = http.address()
    if (!address || typeof address === 'string') throw Error('Missing API port')
    const edge = spawn(env.SHADOW_TEST_CADDY, ['run', '--adapter', 'caddyfile', '--config', '-'], {
      stdio: ['pipe', 'ignore', 'inherit'],
      env: {
        PATH: env.PATH,
        HOME: home,
        XDG_DATA_HOME: home,
        XDG_CONFIG_HOME: home,
        SHADOW_API_PORT: String(address.port),
        SHADOW_CREATIVE_PORT: creativePort,
      },
    })
    ingress = edge
    edge.stdin.end(
      '{' +
        '\n admin off\n persist_config off\n auto_https off\n log {\n level ERROR\n }\n}\nimport ' +
        resolve('../../apps/cloud/Caddyfile') +
        '\n' +
        origin +
        ' {\n bind 127.0.0.1\n import shadow_platform\n}\n',
    )
    for (let i = 0; i < 100; i++) {
      if (edge.exitCode !== null) break
      const r = await fetch(origin + '/api/v1/session').catch(() => null)
      if (r?.ok) return { ...site, close, origin }
      await delay(100)
    }
    throw Error('Test ingress did not start')
  } catch (e) {
    await close()
    throw e
  }
}
