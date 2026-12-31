/** Independent client for a Ninoid compute controller, not an account session. */
export type ComputeRuntime = 'runc' | 'systrap'
export type ComputeTool =
  | 'system.info'
  | 'file.list'
  | 'file.get'
  | 'input.read'
  | 'report.create'
  | 'file.put'
  | 'file.remove'
  | 'asset.digest'
  | 'text.stats'
  | 'text.search'
  | 'project.digest'
  | 'media.thumbnail'
  | 'media.preview'
  | 'agent.verify'

export type AutosaveSeconds = 0 | 30 | 60 | 300 | 900
export type ComputeStorage = 0 | 8 | 16 | 32 | 64
export type ComputerPreset =
  | 'terminal'
  | 'desktop'
  | 'media'
  | 'workspace'
  | 'game'
  | 'render'
  | 'development'
  | 'site'
  | 'bot'
  | 'custom'
export interface ComputeRates {
  currency: string
  /** Monthly prices in millionths of one currency unit. */
  vcpu: number
  memoryGib: number
  storageGib: number
}
export interface ComputeOffer {
  version: number
  region: string
  rates: ComputeRates | null
}
export interface ComputePlan {
  tier: 'compact' | 'balanced' | 'performance'
  cpu: number
  mem: number
  storageMiB: ComputeStorage
  monthlyMicros: number | null
  free: boolean
}
export interface ComputerSpec {
  os?: 'linux'
  preset?: ComputerPreset
  storageMiB?: ComputeStorage
  region?: string
  offerVersion?: number
  cpu?: number
  mem?: number
}
export interface ComputeQuote extends Omit<ComputePlan, 'tier'> {
  os: 'linux'
  preset: ComputerPreset
  runtime: ComputeRuntime
  offer: ComputeOffer
  supported: boolean
  remaining: number
  paused: boolean
}
export type ComputePurpose =
  | 'documents'
  | 'python'
  | 'development'
  | 'automation'
  | 'desktop'
  | 'media'
  | 'website'
  | 'bot'
  | 'game'
  | 'render'
export type PickerTool = 'system.info' | 'file.list' | 'project.digest'
export interface ComputePicker {
  context: string
  tenant: string
  project: string
  tool: PickerTool
  access: string | null
  targets: { name: string; runtime: ComputeRuntime; held: boolean; ready: boolean; queue: number }[]
  recommended: string | null
  binding: { id: number; computer: string } | null
}
/** Calendar month commitment, in millionths. A null limit means no ceiling. */
export interface ComputeBudget {
  tenant: string
  project: string | null
  period: string
  version: number
  currency: string | null
  limitMicros: number | null
  committedMicros: number | null
  activeMicros: number | null
  availableMicros: number | null
  unpricedActive: number
  otherCurrencyUnits: number
}
export interface ComputeProposal {
  projectBudget?: ComputeBudget
  proposal: string
  context: string
  purpose: ComputePurpose
  action: 'create' | 'reuse'
  computer: string
  os: 'linux'
  preset: ComputerPreset
  runtime: ComputeRuntime
  cpu: number
  mem: number
  storageMiB: ComputeStorage
  region: string
  binding: number | null
  generation: number | null
  offerVersion: number | null
  currency: string | null
  monthlyMicros: number | null
  expires: string
}
export type ComputeApproval = { context: string; proposal: string; confirm: string } & (
  | { currency?: never; maxMonthlyMicros?: never; acceptUnpriced?: never }
  | { currency: string; maxMonthlyMicros: number; acceptUnpriced?: never }
  | { currency?: never; maxMonthlyMicros?: never; acceptUnpriced: true }
)
export interface ComputeProvisionReceipt {
  projectBudget?: ComputeBudget
  action: 'create' | 'reuse'
  context: string
  computer: string
  binding: number
  replayed: boolean
}
export interface ComputerCatalog {
  os: 'linux'
  offer: ComputeOffer
  storageMiB: ComputeStorage[]
  remaining: number
  paused: boolean
  items: {
    preset: ComputerPreset
    cpu: number
    mem: number
    requires: string[]
    initialFiles: string[]
    choices: { runtime: ComputeRuntime; free: boolean; drive: boolean; plans: ComputePlan[] }[]
  }[]
}
export interface ComputeComputer {
  os: 'linux'
  offer: ComputeOffer
  preset: ComputerPreset
  requirements: string[]
  sessionModes: ComputerSession['mode'][]
  config_version: number
  started: string | null
  metrics: {
    sampled: string
    cpuMilli: number
    memoryBytes: number
    processes: number
    intervalMs: number
  } | null
  recent?: { id: number; kind: string; at: string }[]
  home: 'temporary' | 'checkpoint' | 'local' | 'none'
  recoveries: number
  /** File scan, plus kernel counters where enforced. Neither is a bill or a checkpoint. */
  homeUsage: {
    allocatedBytes: number
    logicalBytes: number
    files: number
    partial: boolean
    limitBytes: number | null
    /** Charged blocks, including directory and filesystem metadata. */
    usedBytes?: number
    usedInodes?: number
    limitInodes?: number
    sampled: string
  } | null
  homeService: {
    state: 'disabled' | 'starting' | 'running' | 'backoff' | 'invalid' | 'failed'
    starts: number
    exit: number | null
    schedule?: {
      total: number
      enabled: number
      failed: number
      running: boolean
      /** UTC seconds since the Unix epoch */
      next: number | null
      invalid: boolean
    } | null
  } | null
  storage_mib: ComputeStorage
  drive_bytes: number
  drive_version: number
  autosave_seconds: AutosaveSeconds
  autosaving: boolean
  autosave_due: string | null
  saved_at: string | null
  id: number
  name: string
  tenant: string
  project: string
  runtime: ComputeRuntime
  generation: number
  online: boolean
  cpu: number
  mem: number
  revision: number
  state:
    | 'pending'
    | 'starting'
    | 'ready'
    | 'removing'
    | 'sleeping'
    | 'stopped'
    | 'deleted'
    | 'failed'
  desired: 'running' | 'sleeping' | 'stopped' | 'deleted'
  owner_mode: boolean
  busy: boolean
  queue: number
  issue: string | null
  workspaceBytes: number
  workspace_seq: number
  workspace_state: 'idle' | 'opening' | 'live' | 'saving' | 'checkpoint'
  tools: ComputeTool[]
}
export interface ComputeSubmission {
  computer: string
  key: string
  tool: ComputeTool
  input?: Record<string, unknown>
  waitMs?: number
}
export interface ComputeTarget {
  context: string
  tool: ComputeTool
  computer?: string
  preset?: ComputerPreset
  input?: Record<string, unknown>
}
export interface ComputeSelection {
  context: string
  binding: number | null
  reason: 'automatic' | 'bound' | 'manual' | 'grant'
  computer: string
  generation: number
  preset: ComputerPreset
}
export interface ComputeBinding {
  id: number
  context: string
  computer: string
  preset: ComputerPreset
  state: ComputeComputer['state']
  owner_mode: boolean
  created: string
}
export type ComputeDispatch = ComputeTarget & { key: string; waitMs?: number; observeMs?: number }
export interface ComputeTask {
  selection: ComputeSelection | null
  id: number
  tenant: string
  project: string
  computer: number
  request_key: string
  tool: ComputeTool
  replayed?: boolean
  state: 'queued' | 'running' | 'failed' | 'expired' | 'succeeded' | 'cancelled' | 'unknown'
  waitMs: number
  runMs: number | null
  issue: string | null
  cpu_us: number | null
  peak_bytes: number | null
  result?: unknown
}
export interface ComputePolicy {
  tenant: string
  pool?: string
  weight?: number
  machines?: number
  active?: number
  pending?: number
  reservedPending?: number
  cpu?: number
  mem?: number
  allowRunc?: boolean
  monthlyLimit?: number
}
export type ComputeProjectPolicy = { project: string } & Pick<
  ComputePolicy,
  'tenant' | 'active' | 'pending' | 'machines' | 'cpu' | 'mem' | 'monthlyLimit'
>
export interface ComputePolicyDocument {
  version: 1
  cluster: string
  clusterId: string
  limit: number
  tenants: Required<ComputePolicy>[]
  projects: Required<ComputeProjectPolicy>[]
  nodes: { node: string; slots: number }[]
}
export interface ComputePolicyPlan {
  cluster: string
  clusterId: string
  fingerprint: string
  applied: boolean
  changes: {
    op: 'cluster.configure' | 'tenant.put' | 'project.configure' | 'node.slots'
    before: Record<string, unknown> | null
    after: Record<string, unknown>
  }[]
}
export type ComputeKind = 'computer' | 'bot' | 'app'
export interface ComputeFleetItem {
  movingTo: string | null
  diskPinned: boolean
  kind: ComputeKind
  id: number
  generation: number
  node: string | null
  tenant: string
  project: string
  runtime: ComputeRuntime
  state: ComputeComputer['state']
  desired: ComputeComputer['desired']
  online: boolean
  draining: boolean
  busy: boolean
  queued: number
  owner_mode: boolean
  cpu: number
  mem: number
  touched: string
}
export interface ComputePressure {
  uptimeSeconds: number
  dedicatedNodeChannel: boolean
  clients: number
  clientLimit: number
  nodeConnections: number
  nodeLimit: number
  droppedClients: number
  droppedNodes: number
  inflight: number
  requestLimit: number
  accepted: number
  replays: number
  backpressure: number
  rejected: number
  unavailable: number
  appResponses: number
  appThrottled: number
  appUncertain: number
  appDeclined: number
  appInflight: number
  appLimit: number
}
export interface ComputeClusterStatus {
  offer: ComputeOffer
  pressure: ComputePressure
  oldestQueuedMs: number
  name: string
  paused: boolean
  controllerTerm: number
  schedulerTerm: number
  schedulerOnline: boolean
  queue_cap: number
  reservedQueue: number
  unusedReservedQueue: number
  nodes: number
  tenants: number
  computers: number
  ready: number
  placed: number
  pending: number
  running: number
  queued: number
  pendingRemoval: number
}
export interface ComputeUsage {
  allocationBasis: 'reserved_mcpu'
  allocatedNodeSeconds: number
  allocatedCost: number | null
  reservedSeconds: number
  busyNodeSeconds: number
  busyNodeCost: number | null
  hourlyPrice: number | null
  items: {
    tenant: string
    project: string
    runtime: ComputeRuntime
    kind: ComputeKind
    total: number
    succeeded: number
    cancelled: number
    unknown: number
    failed: number
    expired: number
    measured: number
    cpu_us: number | null
    peak_bytes: number | null
    reserved_seconds: number
    allocated_node_seconds: number
    allocated_cost: number | null
    service_seconds: number | null
    wait_p95_ms: number | null
  }[]
}
export type ComputeIdentity =
  | { role: 'admin'; cluster: string }
  | {
      role: 'project'
      tenant: string
      project: string
      pool: string
      expires: string
      allowRunc: boolean
      maxQueued: number
      reservedPending: number
      maxActive: number
      maxMachines: number
      maxCpu: number
      maxMem: number
      monthlyLimit: number
      access: string | null
      tools: ComputeTool[] | null
    }

export interface ComputeAsset {
  id: number
  computer: number
  name: string
  bytes: number
  sha256: string
  received: number
  complete: boolean
  created: string
}
async function checksum(data: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', Uint8Array.from(data).buffer)
  return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, '0')).join('')
}

export type ComputeArtifactStatus = 'pending' | 'approved' | 'rejected' | 'removed'
export interface ComputeArtifact {
  id: number
  tenant: string
  project: string
  computer: number
  job: number
  attempt: number
  generation: number
  runtime: ComputeRuntime
  image: string
  tool: 'media.preview'
  tool_version: string
  source: Pick<ComputeAsset, 'id' | 'name' | 'bytes' | 'sha256'>
  sha256: string
  bytes: number
  content_type: 'image/jpeg'
  status: ComputeArtifactStatus
  version: number | null
  created: string
  reviewed: string | null
  reviewer_revision: number | null
  replayed?: boolean
}

export interface ComputerSession {
  path: '/api/compute/v1/session'
  protocol: 'ninoid.session.v1'
  mode: 'terminal' | 'desktop' | 'ssh'
  computer: string
  generation: number
  expiresIn: number
  ticket: string
}

export type HostedKind = 'app' | 'bot'
export interface HostedDeployment {
  /** Only for apps. Must be resupplied on each deploy, publish or rollback. */
  environment?: Record<string, string>
  name: string
  version: number
  key: string
  entry: string
  files: Record<string, string>
  runtime?: ComputeRuntime
  cpu?: number
  mem?: number
}
export interface ComputeSnapshot {
  id: string
  name: string
  created: string
  revision: number
  paths: string[]
}
export interface SnapshotPublication extends Omit<HostedDeployment, 'files'> {
  computer: string
  snapshotId: string
  include?: string[]
}
export interface ReleaseOrigin {
  computer: string
  snapshotId: string
  snapshot: string
  revision: number
  entry: string
  paths: string[]
}
export interface ReleaseReceipt {
  kind: HostedKind
  name: string
  version: number
  state: 'candidate' | 'active' | 'draining' | 'replaced' | 'failed' | 'stopped'
  sha256: string
  replayed: boolean
}
export interface HostedRelease extends Omit<ReleaseReceipt, 'replayed'> {
  ready: boolean
  recoverable: boolean
  allocation: string
  generation: number
  restarts: number
  created: string
  switched: string | null
  issue: string | null
  rolledBackFrom: number | null
  origin: ReleaseOrigin | null
  cpu: number
  mem: number
  runtime: ComputeRuntime
}
export interface HostedService {
  name: string
  kind: HostedKind
  version: number
  active: HostedRelease | null
  latest: HostedRelease
  ready: boolean
}
export interface BotTurn {
  waitMs?: number | null
  runMs?: number | null
  id: number
  key: string
  state: ComputeTask['state']
  replayed?: boolean
  version?: number
  reply?: string | null
  issue?: string | null
}
export interface ComputeEndpoint {
  id: number
  host: string
  name: string
  kind: HostedKind
  allowWrite: boolean
  expires: string
}
export type EndpointIssue = { host: string; name: string; digest: string; ttl: number } & (
  | { kind: 'bot'; allowWrite?: false }
  | { kind: 'app'; allowWrite?: boolean }
)
export interface EndpointEvent {
  name: string
  host: string
  key: string
  session: string
  text: string
  observeMs?: number
}

export interface AppRequest {
  path?: string
  method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  data?: string
  contentType?:
    | 'application/json'
    | 'text/plain'
    | 'application/octet-stream'
    | 'application/x-www-form-urlencoded'
}
export interface AppResponse {
  status: number
  version: number
  contentType: string
  data: string
}

export type ComputeRequest =
  | {
      op: 'session.open'
      computer: string
      mode: ComputerSession['mode']
      rows?: number
      columns?: number
    }
  | { op: 'computer.autosave'; computer: string; everySeconds: AutosaveSeconds; version: number }
  | { op: 'session.save'; computer: string }
  | {
      op: 'session.discard'
      computer: string
      confirm: string
      ifMatch?: Pick<ComputeComputer, 'id' | 'generation' | 'workspace_seq'>
    }
  | ({ op: 'app.deploy' | 'bot.deploy' } & HostedDeployment)
  | ({ op: 'app.publish' | 'bot.publish' } & SnapshotPublication)
  | { op: 'app.list' | 'bot.list'; after?: string }
  | { op: 'app.get' | 'bot.get' | 'app.history' | 'bot.history'; name: string }
  | { op: 'app.logs' | 'bot.logs'; name: string; version?: number }
  | { op: 'app.stop' | 'app.delete' | 'bot.stop'; name: string; version: number; confirm: string }
  | {
      op: 'app.rollback' | 'bot.rollback'
      environment?: Record<string, string>
      name: string
      version: number
      target: number
      key: string
    }
  | { op: 'bot.send'; name: string; key: string; session: string; text: string }
  | { op: 'bot.receipt'; name: string; key: string }
  | ({ op: 'endpoint.issue' } & EndpointIssue)
  | { op: 'endpoint.list' }
  | { op: 'endpoint.revoke'; id: number }
  | ({ op: 'endpoint.fetch'; name: string; host: string } & AppRequest)
  | ({ op: 'endpoint.event' } & EndpointEvent)
  | ({ op: 'app.request'; name: string } & AppRequest)
  | { op: 'policy.export' }
  | { op: 'policy.plan'; policy: ComputePolicyDocument }
  | { op: 'policy.apply'; policy: ComputePolicyDocument; confirm: string }
  | { op: 'artifact.list'; status?: ComputeArtifactStatus; after?: number }
  | { op: 'artifact.get'; id: number }
  | { op: 'artifact.read' | 'artifact.approve' | 'artifact.reject'; id: number; sha256: string }
  | { op: 'artifact.remove'; id: number; sha256: string; confirm: number }
  | { op: 'asset.list'; computer: string }
  | { op: 'asset.begin'; computer: string; asset: string; bytes: number; sha256: string }
  | { op: 'asset.status'; computer: string; asset: string }
  | {
      op: 'asset.part'
      computer: string
      asset: string
      upload: number
      offset: number
      data: string
      sha256: string
    }
  | { op: 'asset.finish'; computer: string; asset: string; upload: number }
  | { op: 'asset.read'; computer: string; asset: string; upload: number; offset: number }
  | { op: 'asset.delete'; computer: string; asset: string; upload: number; confirm: string }
  | { op: 'whoami' | 'cluster.status' | 'node.list' | 'tenant.list' }
  | { op: 'usage'; kind?: ComputeKind; tenant?: string; project?: string; hourlyPrice?: string }
  | ({ op: 'project.configure' } & ComputeProjectPolicy)
  | { op: 'project.list'; tenant?: string }
  | { op: 'access.list'; computer: string }
  | {
      op: 'access.issue'
      computer: string
      access: string
      tools: ComputeTool[]
      digest: string
      ttl?: number
    }
  | { op: 'access.revoke'; computer: string; access: string }
  | {
      op: 'events' | 'audit' | 'computer.list' | 'task.list'
      after?: number
      computer?: string
      tenant?: string
    }
  | ({ op: 'cluster.offer' } & ComputeOffer)
  | { op: 'cluster.configure'; paused?: boolean; limit?: number }
  | ({ op: 'tenant.put' } & ComputePolicy)
  | { op: 'tenant.disable' | 'tenant.enable'; tenant: string }
  | {
      op: 'project.issue'
      tenant: string
      project: string
      digest: string
      ttl?: number
      rotate?: boolean
    }
  | { op: 'project.revoke'; tenant: string; project: string }
  | {
      op: 'node.put'
      node: string
      sharedPreview?: boolean
      tenant?: string
      pool?: string
      digest: string
      runtimes: ComputeRuntime[]
      cpu?: number
      mem?: number
      slots?: number
      rotate?: boolean
    }
  | { op: 'budget.get'; tenant?: string; project?: string }
  | {
      op: 'budget.set'
      tenant: string
      project?: string
      version: number
      currency: string
      limitMicros: number
    }
  | { op: 'budget.clear'; tenant: string; project?: string; version: number; confirm: string }
  | {
      op: 'fleet.list'
      kind?: ComputeKind
      node?: string
      tenant?: string
      project?: string
      after?: number
    }
  | {
      op: 'fleet.move' | 'fleet.replan'
      id: number
      generation: number
      node: string
      destination: string
      confirm: number
    }
  | { op: 'fleet.sleep'; id: number; generation: number; node: string; confirm: number }
  | { op: 'node.slots'; node: string; slots: number }
  | { op: 'node.drain' | 'node.resume' | 'node.disable'; node: string }
  | ({ op: 'computer.create'; computer: string; runtime?: ComputeRuntime } & ComputerSpec)
  | {
      op: 'computer.resize'
      computer: string
      cpu: number
      mem: number
      storageMiB: ComputeStorage
      version: number
      offerVersion: number
    }
  | { op: 'computer.restart'; computer: string; generation: number }
  | { op: 'computer.picker'; context: string; tool: PickerTool }
  | { op: 'computer.plan'; context: string; purpose: ComputePurpose }
  | ({ op: 'computer.approve' } & ComputeApproval)
  | ({ op: 'computer.quote'; runtime?: ComputeRuntime } & ComputerSpec)
  | {
      op:
        | 'computer.get'
        | 'computer.start'
        | 'computer.stop'
        | 'computer.sleep'
        | 'computer.hold'
        | 'computer.release'
        | 'snapshot.list'
      computer: string
    }
  | { op: 'computer.options' }
  | { op: 'computer.delete'; computer: string; confirm: string }
  | { op: 'snapshot.create'; computer: string; snapshot: string }
  | {
      op: 'snapshot.restore' | 'snapshot.delete'
      computer: string
      snapshot: string
      snapshotId?: string
      confirm: string
    }
  | ({ op: 'computer.select' | 'computer.bind' } & ComputeTarget)
  | { op: 'computer.unbind'; context: string; id: number }
  | { op: 'computer.bindings'; after?: number }
  | ({ op: 'task.dispatch' } & ComputeDispatch)
  | ({ op: 'task.submit' } & ComputeSubmission)
  | { op: 'task.get' | 'task.cancel'; id: number }

export class ComputeError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly retryAfterMs = 0,
  ) {
    super('Compute request failed (' + code + ')')
    this.name = 'ComputeError'
  }
}
export interface ComputeWait {
  signal?: AbortSignal
  /** Client-only deadline. Timeout does not cancel a task. */
  timeoutMs?: number
}
function deadline(options: ComputeWait) {
  const limit = AbortSignal.timeout(options.timeoutMs ?? 180000)
  return options.signal ? AbortSignal.any([limit, options.signal]) : limit
}
function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted()
    const abort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, ms)
    signal.addEventListener('abort', abort, { once: true })
  })
}

export class NinoidCompute {
  readonly #endpoint: string
  readonly #token: string
  readonly #fetch: typeof fetch
  constructor(origin: string, token: string, transport: typeof fetch = globalThis.fetch) {
    const url = new URL(origin)
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash
    )
      throw new TypeError('HTTPS controller origin required')
    if (!/^[a-f0-9]{64}$/.test(token)) throw new TypeError('Invalid compute credential')
    this.#endpoint = url.origin + '/api/compute/v1/request'
    this.#token = token
    this.#fetch = transport
  }
  async request<T = Record<string, unknown>>(
    body: ComputeRequest,
    signal?: AbortSignal,
  ): Promise<T> {
    if ('token' in body) throw new TypeError('Use constructor credentials')
    const timeout = AbortSignal.timeout(10000)
    const res = await this.#fetch(this.#endpoint, {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + this.#token },
      body: JSON.stringify(body),
    })
    const data = (await res.json()) as { error?: string; retryAfterMs?: number } & T
    if (!res.ok || data.error)
      throw new ComputeError(data.error ?? 'transport', res.status, data.retryAfterMs)
    return data
  }
  openSession(
    computer: string,
    mode: ComputerSession['mode'],
    options: { signal?: AbortSignal; columns?: number; rows?: number } = {},
  ) {
    return this.request<ComputerSession>(
      { op: 'session.open', computer, mode, rows: options.rows, columns: options.columns },
      options.signal,
    )
  }
  async connectSession(
    computer: string,
    mode: ComputerSession['mode'],
    options: { signal?: AbortSignal; columns?: number; rows?: number } = {},
  ) {
    const { signal } = options
    const { ticket, path, protocol } = await this.openSession(computer, mode, options)
    if (
      path !== '/api/compute/v1/session' ||
      protocol !== 'ninoid.session.v1' ||
      !/^[a-f0-9]{64}$/.test(ticket)
    )
      throw new ComputeError('invalid_session', 403)
    const target = new URL(path, this.#endpoint)
    target.protocol = 'wss:'
    signal?.throwIfAborted()
    const socket = new WebSocket(target, [protocol, 'ticket.' + ticket])
    socket.binaryType = 'arraybuffer'
    const abort = () => socket.close()
    signal?.addEventListener('abort', abort, { once: true })
    socket.addEventListener('close', () => signal?.removeEventListener('abort', abort), {
      once: true,
    })
    return socket
  }
  async saveAndWait(computer: string, options: ComputeWait = {}) {
    return this.finishSession(computer, false, options)
  }
  async releaseAndWait(computer: string, options: ComputeWait = {}) {
    return this.finishSession(computer, true, options)
  }
  private async finishSession(computer: string, release: boolean, options: ComputeWait) {
    const signal = deadline(options)
    let state = await this.request<ComputeComputer>(
      { op: release ? 'computer.release' : 'session.save', computer },
      signal,
    )
    const seq = state.workspace_seq
    for (;;) {
      if (state.workspace_seq !== seq) throw new ComputeError('stale_target', 409)
      if (state.issue || state.state === 'failed')
        throw new ComputeError(state.issue ?? 'failed', 409)
      if (
        state.state === 'ready' &&
        state.online &&
        (release
          ? !state.owner_mode && state.workspace_state === 'idle'
          : state.workspace_state === 'live')
      )
        return state
      await delay(250, signal)
      state = await this.computer(computer, 'get', signal)
    }
  }
  setAutosave(computer: string, everySeconds: AutosaveSeconds, version: number) {
    return this.request<ComputeComputer>({
      op: 'computer.autosave',
      computer,
      everySeconds,
      version,
    })
  }
  saveSession(computer: string) {
    return this.request<ComputeComputer>({ op: 'session.save', computer })
  }
  discardSession(
    computer: string,
    confirm: string,
    expected?: Pick<ComputeComputer, 'id' | 'generation' | 'workspace_seq'>,
  ) {
    const guard =
      expected === undefined
        ? {}
        : {
            ifMatch: {
              id: expected.id,
              generation: expected.generation,
              workspace_seq: expected.workspace_seq,
            },
          }
    return this.request<ComputeComputer>({ op: 'session.discard', computer, confirm, ...guard })
  }
  async createSnapshot(computer: string, snapshot: string, signal?: AbortSignal) {
    const result = await this.request<ComputeComputer & { snapshot: ComputeSnapshot }>(
      { op: 'snapshot.create', computer, snapshot },
      signal,
    )
    return result.snapshot
  }
  async snapshots(computer: string, signal?: AbortSignal) {
    const page = await this.request<{ items: ComputeSnapshot[] }>(
      { op: 'snapshot.list', computer },
      signal,
    )
    return page.items
  }
  restoreSnapshot(computer: string, snapshot: ComputeSnapshot, confirm: string) {
    return this.request<ComputeComputer>({
      op: 'snapshot.restore',
      computer,
      snapshot: snapshot.name,
      snapshotId: snapshot.id,
      confirm,
    })
  }
  deleteSnapshot(computer: string, snapshot: ComputeSnapshot, confirm: string) {
    return this.request<ComputeComputer>({
      op: 'snapshot.delete',
      computer,
      snapshot: snapshot.name,
      snapshotId: snapshot.id,
      confirm,
    })
  }
  publish(kind: HostedKind, release: SnapshotPublication, signal?: AbortSignal) {
    if (kind !== 'app' && release.environment) throw TypeError('Application environment only')
    return this.request<ReleaseReceipt>(
      { ...release, op: kind === 'bot' ? 'bot.publish' : 'app.publish' },
      signal,
    )
  }
  deploy(kind: HostedKind, release: HostedDeployment, signal?: AbortSignal) {
    if (kind !== 'app' && release.environment) throw TypeError('Application environment only')
    return this.request<ReleaseReceipt>(
      { ...release, op: kind === 'bot' ? 'bot.deploy' : 'app.deploy' },
      signal,
    )
  }
  hosted(kind: HostedKind, name: string, signal?: AbortSignal) {
    return this.request<HostedService>({ op: kind === 'bot' ? 'bot.get' : 'app.get', name }, signal)
  }
  listHosted(kind: HostedKind, after?: string) {
    return this.request<{
      items: (HostedRelease & { activeVersion: number | null; activeReady: boolean })[]
    }>({
      op: kind === 'bot' ? 'bot.list' : 'app.list',
      after,
    })
  }
  releaseHistory(kind: HostedKind, name: string) {
    return this.request<{ items: HostedRelease[] }>({
      op: kind === 'bot' ? 'bot.history' : 'app.history',
      name,
    })
  }
  releaseLogs(kind: HostedKind, name: string, version?: number) {
    return this.request<HostedRelease & { logs: string }>({
      op: kind === 'bot' ? 'bot.logs' : 'app.logs',
      name,
      version,
    })
  }
  rollback(
    kind: HostedKind,
    name: string,
    version: number,
    target: number,
    key: string,
    environment?: Record<string, string>,
  ) {
    if (kind !== 'app' && environment) throw TypeError('Application environment only')
    return this.request<ReleaseReceipt>({
      op: kind === 'bot' ? 'bot.rollback' : 'app.rollback',
      ...(environment && { environment }),
      name,
      version,
      target,
      key,
    })
  }
  stopHosted(kind: HostedKind, name: string, version: number, confirm: string) {
    return this.request<{ ok: true }>({
      op: kind === 'bot' ? 'bot.stop' : 'app.stop',
      name,
      version,
      confirm,
    })
  }
  deleteApp(name: string, version: number, confirm: string) {
    return this.request<{ ok: true }>({ op: 'app.delete', name, version, confirm })
  }
  sendBot(name: string, session: string, text: string, key: string, signal?: AbortSignal) {
    return this.request<BotTurn>({ op: 'bot.send', name, session, text, key }, signal)
  }
  botReceipt(name: string, key: string, signal?: AbortSignal) {
    return this.request<BotTurn>({ op: 'bot.receipt', name, key }, signal)
  }
  /** Only the digest of a separately stored random 64-hex credential crosses this boundary. */
  issueEndpoint(grant: EndpointIssue, signal?: AbortSignal) {
    return this.request<{ ok: true; id: number; expires: string }>(
      { ...grant, op: 'endpoint.issue' },
      signal,
    )
  }
  listEndpoints(signal?: AbortSignal) {
    return this.request<{ items: ComputeEndpoint[] }>({ op: 'endpoint.list' }, signal)
  }
  revokeEndpoint(id: number, signal?: AbortSignal) {
    return this.request<{ ok: true; id: number }>({ op: 'endpoint.revoke', id }, signal)
  }
  /** Requires a client configured with this specific endpoint's token. */
  endpointFetch(host: string, name: string, request: AppRequest = {}, signal?: AbortSignal) {
    return this.request<AppResponse>({ ...request, name, host, op: 'endpoint.fetch' }, signal)
  }
  /** Reuse the same key and event when a submission or reply is uncertain. */
  endpointEvent(event: EndpointEvent, signal?: AbortSignal) {
    return this.request<BotTurn>({ ...event, op: 'endpoint.event' }, signal)
  }
  appRequest(name: string, request: AppRequest = {}, signal?: AbortSignal) {
    return this.request<AppResponse>({ ...request, name, op: 'app.request' }, signal)
  }
  async waitForBot(name: string, key: string, options: ComputeWait = {}) {
    const signal = deadline(options)
    for (;;) {
      const turn = await this.botReceipt(name, key, signal)
      if (!['queued', 'running'].includes(turn.state)) return turn
      await delay(250, signal)
    }
  }
  async waitForRelease(kind: HostedKind, name: string, version: number, options: ComputeWait = {}) {
    const signal = deadline(options)
    for (;;) {
      const { logs: _, ...release } = await this.request<HostedRelease & { logs: string }>(
        { op: kind === 'bot' ? 'bot.logs' : 'app.logs', name, version },
        signal,
      )
      if (release.state !== 'candidate') return release
      await delay(250, signal)
    }
  }
  /** Repeat an interrupted call with the same name and bytes. */
  async uploadAsset(
    computer: string,
    asset: string,
    source: Uint8Array,
    signal?: AbortSignal,
  ): Promise<ComputeAsset> {
    if (source.length < 1 || source.length > 8388608) throw new RangeError('Invalid asset size')
    const input = Uint8Array.from(source)
    const sha256 = await checksum(input)
    const initial = await this.request<ComputeAsset>(
      { op: 'asset.begin', computer, asset, bytes: input.length, sha256 },
      signal,
    )
    if (
      initial.bytes !== input.length ||
      initial.sha256 !== sha256 ||
      !Number.isInteger(initial.received) ||
      initial.received < 0 ||
      initial.received > input.length ||
      (initial.received !== input.length && initial.received % 65536 !== 0)
    )
      throw new ComputeError('invalid_offset', 409)
    const upload = initial.id
    for (let offset = initial.received; offset < input.length; offset += 65536) {
      const part = input.subarray(offset, offset + 65536)
      let raw = ''
      for (const byte of part) raw += String.fromCharCode(byte)
      const ack = await this.request<ComputeAsset>(
        {
          op: 'asset.part',
          computer,
          asset,
          upload,
          offset,
          data: btoa(raw),
          sha256: await checksum(part),
        },
        signal,
      )
      if (ack.id !== upload || !(ack.received >= offset + part.length))
        throw new ComputeError('offset_mismatch', 409)
    }
    const result = await this.request<ComputeAsset>(
      { op: 'asset.finish', computer, asset, upload },
      signal,
    )
    if (!result.complete || result.sha256 !== sha256 || result.id !== upload)
      throw new ComputeError('checksum_mismatch', 409)
    return result
  }
  async downloadAsset(computer: string, asset: string, signal?: AbortSignal): Promise<Uint8Array> {
    const info = await this.request<ComputeAsset>({ op: 'asset.status', computer, asset }, signal)
    if (!info.complete || info.bytes < 1 || info.bytes > 8388608)
      throw new ComputeError('incomplete', 409)
    const data = new Uint8Array(info.bytes)
    for (let offset = 0; offset < info.bytes; offset += 65536) {
      const part = await this.request<{ offset: number; data: string; sha256: string }>(
        { op: 'asset.read', computer, asset, upload: info.id, offset },
        signal,
      )
      const bytes = Uint8Array.from(atob(part.data), (x) => x.charCodeAt(0))
      if (
        part.offset !== offset ||
        bytes.length !== Math.min(65536, info.bytes - offset) ||
        (await checksum(bytes)) !== part.sha256
      )
        throw new ComputeError('checksum_mismatch', 409)
      data.set(bytes, offset)
    }
    if ((await checksum(data)) !== info.sha256) throw new ComputeError('checksum_mismatch', 409)
    return data
  }
  artifacts(filter: { status?: ComputeArtifactStatus; after?: number } = {}) {
    return this.request<{ items: ComputeArtifact[] }>({ ...filter, op: 'artifact.list' })
  }
  artifact(id: number, signal?: AbortSignal) {
    return this.request<ComputeArtifact>({ op: 'artifact.get', id }, signal)
  }
  async downloadArtifact(id: number, sha256: string, signal?: AbortSignal) {
    const reply = await this.request<ComputeArtifact & { data: string }>(
      { op: 'artifact.read', id, sha256 },
      signal,
    )
    if (
      reply.id !== id ||
      reply.sha256 !== sha256 ||
      reply.content_type !== 'image/jpeg' ||
      !(reply.bytes > 0 && reply.bytes <= 98304) ||
      typeof reply.data !== 'string' ||
      reply.data.length > 131072
    )
      throw new ComputeError('checksum_mismatch', 409)
    let data: Uint8Array
    try {
      data = Uint8Array.from(atob(reply.data), (x) => x.charCodeAt(0))
    } catch {
      throw new ComputeError('checksum_mismatch', 409)
    }
    if (data.length !== reply.bytes || (await checksum(data)) !== sha256)
      throw new ComputeError('checksum_mismatch', 409)
    return data
  }
  reviewArtifact(id: number, sha256: string, decision: 'approve' | 'reject') {
    if (decision !== 'approve' && decision !== 'reject') throw new TypeError('Unknown decision')
    return this.request<ComputeArtifact>({
      op: decision === 'approve' ? 'artifact.approve' : 'artifact.reject',
      id,
      sha256,
    })
  }
  removeArtifact(id: number, sha256: string, confirm: number) {
    if (confirm !== id) throw new TypeError('Confirm the artifact ID')
    return this.request<ComputeArtifact>({ op: 'artifact.remove', id, sha256, confirm })
  }
  whoami() {
    return this.request<ComputeIdentity>({ op: 'whoami' })
  }
  exportPolicy() {
    return this.request<ComputePolicyDocument>({ op: 'policy.export' })
  }
  planPolicy(policy: ComputePolicyDocument) {
    return this.request<ComputePolicyPlan>({ op: 'policy.plan', policy })
  }
  applyPolicy(policy: ComputePolicyDocument, confirm: string) {
    if (!/^[a-f0-9]{64}$/.test(confirm))
      throw new TypeError('Confirm the reviewed policy fingerprint')
    return this.request<ComputePolicyPlan>({ op: 'policy.apply', policy, confirm })
  }
  configureProject(policy: ComputeProjectPolicy) {
    return this.request<{ ok: true }>({ ...policy, op: 'project.configure' })
  }
  setOffer(offer: ComputeOffer) {
    return this.request<ComputeOffer>({ ...offer, op: 'cluster.offer' })
  }
  clusterStatus() {
    return this.request<ComputeClusterStatus>({ op: 'cluster.status' })
  }
  /** Full policy replacement. Omitted values take their documented defaults. */
  putTenant(policy: ComputePolicy) {
    return this.request<{ ok: true }>({ ...policy, op: 'tenant.put' })
  }
  fleet(
    filter: {
      kind?: ComputeKind
      node?: string
      tenant?: string
      project?: string
      after?: number
    } = {},
  ) {
    return this.request<{ items: ComputeFleetItem[] }>({ ...filter, op: 'fleet.list' })
  }
  /** Project callers must omit scope. Operators specify a tenant or a tenant and project. */
  budget(scope?: { tenant: string; project?: string }) {
    return this.request<ComputeBudget>({ ...scope, op: 'budget.get' })
  }
  setBudget(input: {
    tenant: string
    project?: string
    version: number
    currency: string
    limitMicros: number
  }) {
    if (!Number.isSafeInteger(input.limitMicros) || input.limitMicros < 0)
      throw new TypeError('Invalid monthly limit')
    return this.request<ComputeBudget>({ ...input, op: 'budget.set' })
  }
  clearBudget(input: { tenant: string; project?: string; version: number; confirm: string }) {
    if (input.confirm !== (input.project ?? input.tenant))
      throw new TypeError('Confirm the budget scope')
    return this.request<ComputeBudget>({ ...input, op: 'budget.clear' })
  }
  /** Request a cold move. Wait for a new online generation in fleet() before serving traffic. */
  moveIdle(
    target: Pick<ComputeFleetItem, 'node' | 'generation' | 'id'>,
    destination: string,
    confirm: number,
  ) {
    if (!target.node || !destination || destination === target.node || confirm !== target.id)
      throw new TypeError('Confirm the current ID and a different destination node')
    return this.request<{ ok: true; id: number; state: 'removing'; replayed?: boolean }>({
      op: 'fleet.move',
      node: target.node,
      id: target.id,
      generation: target.generation,
      destination,
      confirm,
    })
  }
  /** Change the reserved node only after the previous workload has exited. */
  replanMove(
    target: Pick<ComputeFleetItem, 'id' | 'generation' | 'node' | 'state' | 'movingTo'>,
    destination: string,
    confirm: number,
  ) {
    if (
      target.node !== null ||
      target.state !== 'pending' ||
      !target.movingTo ||
      !destination ||
      destination === target.movingTo ||
      confirm !== target.id
    )
      throw new TypeError('Confirm a detached reservation and a different destination')
    return this.request<{ ok: true; id: number; generation: number; state: 'pending' }>({
      op: 'fleet.replan',
      node: target.movingTo,
      id: target.id,
      generation: target.generation,
      destination,
      confirm,
    })
  }
  sleepIdle(target: Pick<ComputeFleetItem, 'node' | 'generation' | 'id'>, confirm: number) {
    if (!target.node || confirm !== target.id) throw new TypeError('Confirm the placed computer ID')
    return this.request<{ ok: true; id: number; generation: number; state: 'removing' }>({
      op: 'fleet.sleep',
      node: target.node,
      id: target.id,
      generation: target.generation,
      confirm,
    })
  }
  usage(
    options: { kind?: ComputeKind; tenant?: string; project?: string; hourlyPrice?: string } = {},
  ) {
    return this.request<ComputeUsage>({ ...options, op: 'usage' })
  }
  /** Server-selected suggestion, valid for at most two minutes. No machine is created. */
  planComputer(context: string, purpose: ComputePurpose, signal?: AbortSignal) {
    return this.request<ComputeProposal>({ op: 'computer.plan', context, purpose }, signal)
  }
  /** Supply a reviewed proposal, its exact name and the user's explicit spend decision. */
  approveComputer(approval: ComputeApproval, signal?: AbortSignal) {
    return this.request<ComputeProvisionReceipt>({ ...approval, op: 'computer.approve' }, signal)
  }
  quote(runtime: ComputeRuntime = 'systrap', spec: ComputerSpec = {}, signal?: AbortSignal) {
    return this.request<ComputeQuote>({ ...spec, op: 'computer.quote', runtime }, signal)
  }
  resize(
    computer: string,
    changes: {
      cpu: number
      mem: number
      storageMiB: ComputeStorage
      version: number
      offerVersion: number
    },
  ) {
    return this.request<ComputeComputer>({ ...changes, computer, op: 'computer.resize' })
  }
  restart(computer: string, generation: number) {
    return this.request<ComputeComputer>({ computer, generation, op: 'computer.restart' })
  }
  computerOptions(signal?: AbortSignal) {
    return this.request<ComputerCatalog>({ op: 'computer.options' }, signal)
  }
  computers(after = 0) {
    return this.request<{ items: ComputeComputer[] }>({ op: 'computer.list', after })
  }
  create(computer: string, runtime: ComputeRuntime = 'systrap', limits: ComputerSpec = {}) {
    return this.request<ComputeComputer>({ ...limits, op: 'computer.create', computer, runtime })
  }
  computer(
    computer: string,
    action: 'get' | 'start' | 'sleep' | 'stop' | 'hold' | 'release' = 'get',
    signal?: AbortSignal,
  ) {
    return this.request<ComputeComputer>(
      {
        op: ('computer.' + action) as
          | 'computer.get'
          | 'computer.start'
          | 'computer.sleep'
          | 'computer.stop'
          | 'computer.hold'
          | 'computer.release',
        computer,
      },
      signal,
    )
  }
  async ready(computer: string, options: ComputeWait = {}) {
    const signal = deadline(options)
    for (;;) {
      const c = await this.computer(computer, 'get', signal)
      if (c.state === 'ready' && c.online) return c
      if (c.desired !== 'running' || c.state === 'failed')
        throw new ComputeError(c.issue ?? c.state, 409)
      await delay(250, signal)
    }
  }
  picker(context: string, tool: PickerTool, signal?: AbortSignal) {
    return this.request<ComputePicker>({ op: 'computer.picker', context, tool }, signal)
  }
  select(input: ComputeTarget, signal?: AbortSignal) {
    return this.request<ComputeSelection>({ ...input, op: 'computer.select' }, signal)
  }
  bind(input: ComputeTarget, signal?: AbortSignal) {
    return this.request<ComputeSelection & { binding: number }>(
      { ...input, op: 'computer.bind' },
      signal,
    )
  }
  bindings(after = 0) {
    return this.request<{ items: ComputeBinding[] }>({ op: 'computer.bindings', after })
  }
  unbind(context: string, id: number) {
    return this.request<{ ok: true }>({ op: 'computer.unbind', context, id })
  }
  dispatch(input: ComputeDispatch, signal?: AbortSignal) {
    return this.request<ComputeTask>({ ...input, op: 'task.dispatch' }, signal)
  }
  submit(input: ComputeSubmission, signal?: AbortSignal) {
    return this.request<ComputeTask>({ ...input, op: 'task.submit' }, signal)
  }
  cancel(id: number) {
    return this.request<ComputeTask>({ op: 'task.cancel', id })
  }
  async wait(id: number, options: ComputeWait = {}): Promise<ComputeTask> {
    const signal = deadline(options)
    for (;;) {
      const task = await this.request<ComputeTask>({ op: 'task.get', id }, signal)
      if (!['queued', 'running'].includes(task.state)) return task
      await delay(250, signal)
    }
  }
  /** Retry only explicitly transient rejections, preserving one immutable job key. */
  async run(
    input: ComputeSubmission | ComputeDispatch,
    options: ComputeWait & { retries?: number } = {},
  ): Promise<ComputeTask> {
    const signal = deadline(options)
    const frozen = structuredClone(input)
    for (let i = 0; ; i++) {
      let task: ComputeTask
      try {
        task =
          'context' in frozen
            ? await this.dispatch(frozen, signal)
            : await this.submit(frozen, signal)
      } catch (err) {
        if (
          !(err instanceof ComputeError) ||
          i >= (options.retries ?? 0) ||
          !Number.isSafeInteger(err.retryAfterMs) ||
          !(err.retryAfterMs > 0 && err.retryAfterMs <= 60000)
        )
          throw err
        const floor = err.retryAfterMs
        const upper = Math.max(floor, Math.min(8000, floor * 2 ** Math.min(i, 5)))
        const minimum = Math.max(floor, Math.floor(upper * 0.75))
        await delay(minimum + Math.round(Math.random() * (upper + 150 - minimum)), signal)
        continue
      }
      if (!['queued', 'running'].includes(task.state)) return task
      return this.wait(task.id, { ...options, signal })
    }
  }
}
