import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { Hono } from 'hono'
import type { Database } from '../../src/db'
import { harnessCatalog } from '../../src/lib/harness-contract'
import { docker, harnessDocker } from '../../src/lib/harness-docker'
import { createComputerToolHandler } from '../../src/modules/compute/services/computer-access.service'
import { reconcileHosting } from '../../src/modules/agents/services/harness-hosting.service'
import {
  announce,
  grantWorker,
  placeWorker,
  renewLease,
} from '../../src/modules/agents/services/harness-scheduler.service'
import { createModelHandler } from './agent-model'
import {
  agentCertificate,
  type CreativeListener,
  connectAgentTunnel,
  gatewayHost,
  gatewayOrigin,
  relayScript,
  studioRuntime,
} from './agent-tunnel'
import { type InteractiveSite, verifyInteractiveSite } from './interactive-computer'

type Cleanup = () => Promise<unknown> | void
type Defer = (cleanup: Cleanup) => void
type StartedWorkers = Map<string, { lease: string; project: string; credential: Buffer }>
const digest = (token: string) => createHash('sha256').update(token).digest()

function configure(settings: Record<string, string | undefined>, defer: Defer) {
  for (const [key, value] of Object.entries(settings)) {
    const prior = process.env[key]
    const set = (v?: string) => {
      if (v === undefined) delete process.env[key]
      else process.env[key] = v
    }
    set(value)
    defer(() => set(prior))
  }
}

async function supervise(
  db: Database,
  user: string,
  daemon: string,
  imageId: string,
  network: string,
  started: StartedWorkers,
  defer: Defer,
) {
  const catalog = harnessCatalog()
  const users = new Set([user])
  const runtime = await harnessDocker(db)
  if (runtime.daemon !== daemon) throw Error('Unexpected fixture daemon')
  for (const release of catalog.values()) await runtime.preflight(release)

  // Only inspect our own hostings. Other supervisors can share this daemon.
  const start = runtime.start
  runtime.start = async (id, revision, release, binding, lease, spec) => {
    if (
      !lease ||
      !spec?.diskMiB ||
      binding?.network !== network ||
      binding.userId !== user ||
      binding.url !== gatewayOrigin ||
      release.imageId !== imageId
    )
      throw Error('Expected a leased, disposable test worker')
    started.set(id, { lease, project: binding.project, credential: digest(binding.agentToken) })
    const limits =
      process.env.SHADOW_TEST_SINGLE_SLOT === '1'
        ? { ...spec, cpu: 1, memoryMiB: 512, diskMiB: 192 }
        : spec
    await start(id, revision, release, binding, lease, limits)
  }
  async function ownedWorkers(remove = false) {
    for (const [id, { lease }] of started) {
      const worker = await runtime.inspect(id)
      if (!worker || worker.image !== imageId || worker.lease !== lease) continue
      if (remove) await runtime.remove(worker.cid)
      else if (worker.running) {
        try {
          await grantWorker(worker.cid, lease, () => renewLease(db, daemon, id, lease))
        } catch (error) {
          // Draining may remove the instance between inspect and the lease challenge.
          const current = await runtime.inspect(id)
          if (current?.running && current.cid === worker.cid) throw error
        }
      }
    }
  }
  defer(() => ownedWorkers(true))
  const controller = new AbortController()
  const { signal } = controller
  async function loop(name: string, task: () => Promise<unknown>, interval: number) {
    while (!signal.aborted) {
      try {
        await task()
      } catch {
        if (!signal.aborted) console.error('Isolated Bot supervisor iteration failed', name)
      }
      await delay(interval, undefined, { signal }).catch(() => {})
    }
  }
  const tasks = [
    loop('ownedWorkers', () => ownedWorkers(), 3000),
    loop(
      'announce',
      () =>
        announce(db, runtime, process.env.SHADOW_TEST_SINGLE_SLOT === '1' ? 1 : 4, catalog, users),
      2500,
    ),
    loop('placeWorker', () => placeWorker(db, runtime), 750),
    loop('reconcileHosting', () => reconcileHosting(db, runtime, catalog, users), 750),
  ]
  defer(async () => {
    controller.abort()
    await Promise.all(tasks)
  })
}

export async function startInteractiveBot(
  site: InteractiveSite,
  user: string,
  daemon: string,
  listener: CreativeListener,
  accessPort?: number,
) {
  const tag = process.env.NINOID_LOCAL_AGENT_IMAGE
  if (!tag || process.env.SHADOW_TEST_INTERACTIVE !== '1' || process.env.SHADOW_TEST_BOT !== '1')
    throw Error('Missing isolated Bot fixture configuration')
  await verifyInteractiveSite(site, user)
  const { db } = site
  const cleanup: Cleanup[] = []
  const defer: Defer = (release) => cleanup.push(release)
  const stop = async () => {
    const failures = []
    while (cleanup.length) {
      try {
        await cleanup.pop()?.()
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length) throw new AggregateError(failures, 'Bot fixture cleanup failed')
  }
  try {
    const base = await docker('image', 'inspect', '--format', '{{.Id}}', tag)
    const home = await mkdtemp(join(tmpdir(), 'shadow-bot-'))
    defer(() => rm(home, { force: true, recursive: true }))
    const certificate = await agentCertificate(home)
    const network = 'shadow-ninoid-' + randomUUID()
    const net = await docker('network', 'create', '--internal', network)
    defer(() => docker('network', 'rm', net))

    // A stopped, unstarted container supplies a throwaway CA layer. Avoid
    // pulling, rebuilding, retagging or changing the operator's image.
    const workdir =
      (await docker('image', 'inspect', '--format', '{{.Config.WorkingDir}}', base)) ||
      '/opt/workload'
    const path = workdir.replace(/\/$/, '') + '/test-ca.pem'
    const source = await docker('create', '--pull=never', '--network=none', base)
    let imageId: string
    try {
      await docker('cp', certificate.pub, source + ':' + path)
      // Creating an isolated CA layer can outlast the 8s worker probe timeout.
      const result = await promisify(execFile)(
        'docker',
        ['commit', '--change', 'ENV NODE_EXTRA_CA_CERTS=' + path, source],
        { timeout: 45000 },
      )
      imageId = result.stdout.trim()
      defer(() => docker('image', 'rm', imageId))
    } finally {
      await docker('rm', '-v', source)
    }

    const token = randomBytes(32).toString('hex')
    const releaseId = 'test-opencode'
    configure(
      {
        SHADOW_SANDBOX_USERS: user,
        SHADOW_SANDBOX_CODE_USERS: user,
        SHADOW_HARNESS_USERS: user,
        SHADOW_NINOID_BINDINGS_FILE: undefined,
        SHADOW_AGENT_RELEASE: releaseId,
        SHADOW_AGENT_ORIGIN: gatewayOrigin,
        SHADOW_AGENT_NETWORK: network,
        SHADOW_AGENT_MODEL_BASE_URL: gatewayOrigin + '/v1',
        SHADOW_AGENT_MODEL: 'openai/gpt-5.4-mini',
        SHADOW_AGENT_MODEL_KEY: token,
        SHADOW_HARNESS_RELEASES: JSON.stringify([
          {
            releaseId,
            harnessId: 'ninoid-opencode',
            harnessVersion: '2.6.7',
            sdkVersion: '0.1.41',
            imageId,
          },
        ]),
      },
      defer,
    )
    const api = new Hono()
    const started: StartedWorkers = new Map()
    api.route(
      '/api/v1/studio/projects',
      studioRuntime(listener, (project, bearer) => {
        const credential = digest(bearer)
        for (const worker of started.values()) {
          if (worker.project === project && timingSafeEqual(credential, worker.credential))
            return true
        }
        return false
      }),
    )
    api.route('/v1', createModelHandler(token))
    if (accessPort) {
      api.route(
        '/api/cloud/computers',
        createComputerToolHandler(
          db,
          new Map([[daemon, 'ws://127.0.0.1:' + accessPort + '/access']]),
          (id) => id === user,
        ),
      )
    }
    const relay = await docker(
      'create',
      '-i',
      '--pull=never',
      '--network',
      network,
      '--network-alias',
      gatewayHost,
      '--read-only',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--user=1000:1000',
      '--memory=128m',
      '--pids-limit=64',
      '--log-driver=none',
      '--entrypoint=node',
      base,
      '-e',
      relayScript,
    )
    defer(() => docker('rm', '-fv', relay))
    const child = spawn('docker', ['start', '-ai', relay], { stdio: ['pipe', 'pipe', 'inherit'] })
    // Node accepts native stream pairs. @types/node 25 only declares the web pair overload.
    const Streams = Duplex as typeof Duplex & {
      from(pair: { readable: NodeJS.ReadableStream; writable: NodeJS.WritableStream }): Duplex
    }
    const pipe = Streams.from({ readable: child.stdout, writable: child.stdin })
    child.once('error', () => pipe.destroy())
    defer(() => {
      pipe.destroy()
    })
    await connectAgentTunnel(pipe, api, certificate)
    await supervise(db, user, daemon, imageId, network, started, defer)
    return stop
  } catch (error) {
    await stop()
    throw error
  }
}
