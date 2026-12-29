import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Database } from '../db'
import {
  checkpointVolume,
  latestCheckpoint,
} from '../modules/agents/services/harness-checkpoint.service'
import { type RuntimeSpec, runtimeLimits, standard, stateMount } from './computer-runtime'
import {
  agentHarness,
  type HarnessRelease,
  heartbeat,
  studioProvider,
  supportedRelease,
} from './harness-contract'
import {
  type Binding,
  bindingDigest,
  bindingMatchesRelease,
  provision,
  volumeIdentity,
  workloadNetwork,
} from './workload-binding'
import { workspaceBucket } from './workspace-objects'

const exec = promisify(execFile)
export async function docker(...args: string[]) {
  const { stdout } = await exec('docker', args, {
    timeout: 8000,
    maxBuffer: 1048576,
    killSignal: 'SIGKILL',
  })
  return stdout.trim()
}

// Bind managed drivers to the inspected network ID. A replacement network with the
// same name cannot take the place of the isolated network between checks.
export async function workerNetwork(
  { network, studio, modelBaseUrl }: Pick<Binding, 'network' | 'studio' | 'modelBaseUrl'>,
  inspect = docker,
) {
  if (!workloadNetwork.test(network)) throw Error('Invalid worker network')
  const raw = await inspect(
    'network',
    'inspect',
    '--format',
    '[{{json .Name}},{{json .Id}},{{json .Internal}}]',
    network,
  )
  const [name, id, internal] = JSON.parse(raw)
  if (name !== network || typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))
    throw Error('Mismatched worker network')
  if (!studio && !modelBaseUrl) return network
  if (internal !== true) throw Error('Managed runtime requires an internal network')
  return id
}
const name = (id: string) => 'shadow-harness-' + id
export async function harnessDocker(db?: Database) {
  const daemon = await docker('info', '--format', '{{.ID}}')
  if (!daemon) throw Error('Missing Docker daemon')
  return {
    daemon,
    async inspect(id: string) {
      const cid = await docker('ps', '-aq', '--no-trunc', '--filter', 'name=^/' + name(id) + '$')
      if (!cid) return null
      if (!/^[a-f0-9]{64}$/.test(cid)) throw Error('Unexpected Docker id')
      const meta = JSON.parse(
        await docker(
          'inspect',
          '--format',
          '[{{json .Config.Labels}},{{json .State.Running}},{{json .Image}}]',
          cid,
        ),
      )
      if (meta[0]?.['shadow.hosting'] !== id) throw Error('Unowned Docker container')
      return {
        cid,
        ...(meta[0]['shadow.binding'] ? { binding: String(meta[0]['shadow.binding']) } : {}),
        ...(meta[0]['shadow.workspace']
          ? {
              identity: String(meta[0]['shadow.workspace']),
              volume: String(meta[0]['shadow.volume']),
            }
          : {}),
        ...(meta[0]['shadow.lease'] ? { lease: String(meta[0]['shadow.lease']) } : {}),
        running: meta[1] === true,
        image: String(meta[2]),
        revision: Number(meta[0]['shadow.revision']),
      }
    },
    async preflight(release: HarnessRelease) {
      if (!supportedRelease(release)) throw Error('Unsupported worker release')
      if (
        (await docker('image', 'inspect', '--format', '{{.Id}}', release.imageId)) !==
        release.imageId
      )
        throw Error('Missing local release')
      if (
        agentHarness(release) &&
        (await docker(
          'image',
          'inspect',
          '--format',
          '{{if eq .Config.WorkingDir "/opt/workload"}}{{index .Config.Labels "workload.checkpoint"}}:{{index .Config.Labels "workload.lease"}}{{else if eq .Config.WorkingDir "/opt/shadow"}}{{index .Config.Labels "shadow.checkpoint"}}:{{index .Config.Labels "shadow.lease"}}{{end}}',
          release.imageId,
        )) !== '1:1'
      )
        throw Error('Worker lacks lease or checkpoint support')
      const pin = agentHarness(release)
      if (pin && studioProvider(pin.id)) {
        const profile = await docker(
          'image',
          'inspect',
          '--format',
          '{{.Config.WorkingDir}}:{{index .Config.Labels "workload.provider"}}:{{index .Config.Labels "workload.version"}}',
          release.imageId,
        )
        if (profile !== `/opt/workload:${pin.id}:${pin.version}`)
          throw Error('Worker image does not match the native release')
      }
    },
    async start(
      id: string,
      revision: number,
      release: HarnessRelease,
      b?: Binding,
      lease?: string,
      spec: RuntimeSpec = { ...standard, diskMiB: 0 },
    ) {
      if (
        !supportedRelease(release) ||
        !!agentHarness(release) !== !!b ||
        (b && (!db || !lease || b.hostingId !== id || !bindingMatchesRelease(b, release)))
      )
        throw Error('Invalid worker binding')
      const identity = b ? volumeIdentity(b) : ''
      if (b && !workspaceBucket()) throw Error('Ninoid hosting requires workspace storage')
      const head =
        b && db
          ? await latestCheckpoint(db, { userId: b.userId, hostingId: id, identity })
          : undefined
      const volume = checkpointVolume(identity, daemon, head)
      const network = b ? await workerNetwork(b) : 'none'
      const cid = await docker(
        'run',
        '--pull=never',
        '-d',
        '--name',
        name(id),
        '--label',
        'shadow.hosting=' + id,
        '--label',
        'shadow.revision=' + revision,
        '--network',
        network,
        ...(b
          ? [
              '--label',
              'shadow.binding=' + bindingDigest(b),
              '--label',
              'shadow.lease=' + lease,
              '--label',
              'shadow.workspace=' + identity,
              '--label',
              'shadow.volume=' + volume,
              ...stateMount(volume, spec.diskMiB),
              '--init',
            ]
          : []),
        '--read-only',
        '--tmpfs',
        `/tmp:rw,noexec,nosuid,nodev,size=${b ? 256 : 32}m,uid=1000,gid=1000,mode=0700`,
        '--user',
        '1000:1000',
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        ...runtimeLimits(b ? spec : { ...standard, cpu: 1, memoryMiB: 256 }),
        '--pids-limit',
        b ? '256' : '64',
        '--log-driver',
        'none',
        '--entrypoint',
        'node',
        release.imageId,
        b ? './harness.mjs' : '/opt/shadow/harness.mjs',
      )
      if (b && db && lease) {
        try {
          await provision(db, cid, b, lease)
        } catch (err) {
          await docker('rm', '-f', cid)
          throw err
        }
      }
    },
    async check(cid: string, drain: boolean) {
      const request = drain
        ? "fetch('http://127.0.0.1:3101/drain',{method:'POST',signal:AbortSignal.timeout(2500)})"
        : "fetch('http://127.0.0.1:3101/status',{signal:AbortSignal.timeout(2500)})"
      const body = await docker(
        'exec',
        cid,
        'node',
        '-e',
        request +
          '.then(async r=>{if(!r.ok)process.exit(1);console.log(await r.text())}).catch(()=>process.exit(1))',
      )
      return heartbeat.parse(JSON.parse(body))
    },
    async remove(cid: string) {
      await docker('rm', '-f', cid)
    },
  }
}
export type HarnessDocker = Awaited<ReturnType<typeof harnessDocker>>
