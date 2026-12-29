import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { Agent, request } from 'node:https'
import { z } from 'zod'
import {
  appHost,
  applicationZone,
  customDomain,
  overlapsAccountHost,
} from '../../../lib/application-contract'
import { AppProblem, rejectApp } from '../../../lib/computer-apps'

const profile = z
  .object({
    owner: z.string().uuid().toLowerCase(),
    tenant: z.string().min(1).max(64),
    project: z.string().min(1).max(64),
    token: z.string().regex(/^[a-f0-9]{64}$/),
    runtime: z.enum(['systrap', 'runc']).default('systrap'),
    cpu: z.number().int().min(100).max(4000).default(250),
    mem: z.number().int().min(64).max(4096).default(128),
  })
  .strict()
const settings = z
  .object({
    controller: z.string().url(),
    ca: z.string().max(65536).optional(),
    profiles: z.array(profile).min(1).max(10000),
  })
  .strict()
export type AppOperation =
  | 'deploy'
  | 'rollback'
  | 'get'
  | 'history'
  | 'stop'
  | 'delete'
  | 'logs'
  | 'request'
export type ComputeReply = {
  version?: number
  active?: { version: number } | null
  ready?: boolean
  latest?: { state: string; issue?: string }
  logs?: string
  items?: { version: number; recoverable: boolean }[]
  status?: number
  contentType?: string
  data?: string
  ok?: boolean
}
export interface AppRuntime {
  zone: string
  origin: (host: string) => string
  enabled: (owner: string) => boolean
  onlineLimit: (owner: string) => Promise<number>
  call: (
    owner: string,
    id: string,
    op: AppOperation,
    params?: Record<string, unknown>,
  ) => Promise<ComputeReply>
}
export const routingName = (id: string) => 'ui-' + id.replaceAll('-', '')
export const defaultHost = (runtime: AppRuntime, id: string) => appHost(id, runtime.zone)
export function appOrigin(
  runtime: AppRuntime,
  app: { id: string; alias: string | null; verifiedUntil: Date | null },
) {
  if (app.alias && app.verifiedUntil && app.verifiedUntil.getTime() > Date.now()) {
    // Never post launch credentials to a former custom zone or an account alias.
    try {
      if (customDomain(app.alias, runtime.zone) === app.alias) return runtime.origin(app.alias)
    } catch {
      // Approval was revoked. The managed origin still belongs to this app.
    }
  }
  return runtime.origin(defaultHost(runtime, app.id))
}

// Trusted operator input only. No API parameter can select a control address,
// token, image, project, compute resource limits or isolation profile.
export function loadAppRuntime(
  path = process.env.SHADOW_COMPUTER_APP_PROFILES,
): AppRuntime | undefined {
  if (!path) return
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  let parsed: z.infer<typeof settings>
  try {
    const info = fstatSync(fd)
    if (
      !info.isFile() ||
      info.mode & 0o077 ||
      info.uid !== process.getuid?.() ||
      info.size > 4194304
    )
      throw Error('Expected an owned private application profile')
    const valid = settings.safeParse(JSON.parse(readFileSync(fd, 'utf8')))
    if (!valid.success) throw Error('Invalid application profiles')
    parsed = valid.data
  } finally {
    closeSync(fd)
  }
  const url = new URL(parsed.controller)
  const zone = applicationZone()
  if (
    !zone ||
    url.protocol !== 'https:' ||
    url.origin !== parsed.controller ||
    overlapsAccountHost(zone)
  ) {
    throw Error('Expected a dedicated application zone and HTTPS controller')
  }
  const port = process.env.SHADOW_APP_LOOPBACK_PORT
  if (
    port &&
    (!zone.endsWith('.localhost') ||
      !/^\d{2,5}$/.test(port) ||
      Number(port) > 65535 ||
      process.env.NODE_ENV === 'production')
  )
    throw Error('Loopback application addresses are for local development only')
  const owners = new Map(parsed.profiles.map((p) => [p.owner, p]))
  if (
    owners.size !== parsed.profiles.length ||
    new Set(parsed.profiles.map((p) => p.token)).size !== owners.size ||
    new Set(parsed.profiles.map((p) => JSON.stringify([p.tenant, p.project]))).size !== owners.size
  )
    throw Error('Applications need distinct per-owner grants')
  const agent = new Agent({
    keepAlive: true,
    maxSockets: 32,
    timeout: 10000,
    ca: parsed.ca,
    rejectUnauthorized: true,
  })
  const checked = new Map<string, { until: number; limit: number }>()
  const send = async (token: string, input: Record<string, unknown>) => {
    const body = JSON.stringify(input)
    if (Buffer.byteLength(body) > 200000) rejectApp('release_too_large', 413)
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const fail = () => reject(new AppProblem('runtime_unavailable', 503))
      const req = request(
        new URL('/api/compute/v1/request', url),
        {
          agent,
          method: 'POST',
          signal: AbortSignal.timeout(9500),
          headers: {
            authorization: 'Bearer ' + token,
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
          },
        },
        (res) => {
          const chunks: Buffer[] = []
          let size = 0
          res.on('error', fail)
          res.on('data', (chunk: Buffer) => {
            size += chunk.length
            if (size > 1048576) {
              res.destroy()
              fail()
              return
            }
            chunks.push(chunk)
          })
          res.on('end', () => {
            try {
              const result = JSON.parse(Buffer.concat(chunks).toString('utf8'))
              if (res.statusCode === 200 && result && typeof result === 'object' && !result.error)
                return resolve(result)
              const reason = typeof result?.error === 'string' ? result.error : ''
              if (
                [
                  'not_found',
                  'not_recoverable',
                  'invalid_environment',
                  'stop_required',
                  'invalid_release',
                  'invalid_source',
                  'invalid_resources',
                  'invalid_web_request',
                  'conflict',
                  'deploying',
                  'stale_version',
                  'retired',
                  'no_eligible_node',
                  'denied',
                  'runtime_denied',
                  'quota',
                  'project_quota',
                  'project_budget',
                  'budget',
                  'overloaded',
                  'not_ready',
                  'payload_too_large',
                  'runtime_unavailable',
                  'offline',
                ].includes(reason)
              ) {
                return reject(
                  new AppProblem(
                    reason,
                    res.statusCode === 429
                      ? 429
                      : res.statusCode === 404
                        ? 404
                        : res.statusCode === 403
                          ? 403
                          : res.statusCode === 503
                            ? 503
                            : 409,
                  ),
                )
              }
            } catch {}
            fail()
          })
        },
      )
      req.on('error', fail)
      req.end(body)
    })
  }
  // Leave room for a replacement even when the steady-state allocation is full.
  // The controller still applies current limits and accounts for non-app usage.
  async function onlineLimit(owner: string) {
    const grant = owners.get(owner)
    if (!grant) return rejectApp('publishing_disabled', 403)
    const cached = checked.get(owner)
    if (cached && cached.until > Date.now()) return cached.limit
    const identity = await send(grant.token, { op: 'whoami' })
    if (
      identity.role !== 'project' ||
      identity.tenant !== grant.tenant ||
      identity.project !== grant.project ||
      identity.access != null ||
      (grant.runtime === 'runc' && identity.allowRunc !== true)
    )
      return rejectApp('profile_mismatch', 403)
    const { maxCpu, maxMem, maxMachines, maxActive } = identity
    const caps = [maxCpu, maxMem, maxMachines, maxActive]
    if (!caps.every((n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0))
      return rejectApp('profile_mismatch', 403)
    const slots = Math.floor(
      Math.min(
        Number(maxActive),
        Number(maxMachines),
        Number(maxCpu) / grant.cpu,
        Number(maxMem) / grant.mem,
      ),
    )
    const limit = slots > 1 ? slots - 1 : slots
    checked.set(owner, { limit, until: Date.now() + 15000 })
    return limit
  }
  return {
    onlineLimit,
    zone,
    origin: (host) =>
      port && host.endsWith('.' + zone) ? 'http://' + host + ':' + port : 'https://' + host,
    enabled: (owner) => owners.has(owner),
    async call(owner, id, op, params = {}) {
      const grant = owners.get(owner)
      if (!grant) return rejectApp('publishing_disabled', 403)
      await onlineLimit(owner)
      const name = routingName(id)
      const limits =
        op === 'deploy' ? { runtime: grant.runtime, cpu: grant.cpu, mem: grant.mem } : {}
      const confirmation = op === 'delete' || op === 'stop' ? { confirm: name } : {}
      return (await send(grant.token, {
        ...params,
        ...limits,
        ...confirmation,
        op: 'app.' + op,
        name,
      })) as ComputeReply
    },
  }
}
