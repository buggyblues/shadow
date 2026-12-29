import { createHash, randomUUID } from 'node:crypto'
import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import type { Database } from '../../../db'
import {
  agentTriggers,
  cloudComputers as computers,
  harnessCheckpoints,
  harnessLeases,
  hostingRevisions,
  hostings,
  sandboxJobs,
  sandboxSnapshots as snapshots,
  workstations,
} from '../../../db/schema'
import {
  appEntry,
  appGeneration,
  appHost,
  customDomain,
  publishApp,
} from '../../../lib/application-contract'
import { updateEnv } from '../../../lib/application-env'
import { resourcePage } from '../../../lib/cloud-pagination'
import { computerAction, runtimeSpec, standard } from '../../../lib/computer-runtime'
import {
  agentHarness,
  approved,
  createHosting,
  harnessCatalog,
} from '../../../lib/harness-contract'
import { computerAgentRelease, turnInput } from '../../../lib/project-agent'
import { starter, starterFiles } from '../../../lib/project-starters'
import { revision } from '../../../lib/sandbox-contract'
import {
  encodeSnapshot,
  WorkspaceStorageError,
  workspaceBucket,
} from '../../../lib/workspace-objects'
import { authMiddleware } from '../../../middleware/auth.middleware'
import { createTriggerHandler } from '../../agents/routes/agent-trigger.handler'
import { hostingView } from '../../agents/routes/harness-hosting.handler'
import { studioBotControl } from '../../agents/routes/studio-bot-control.handler'
import { createApplicationApprovalHandler } from '../../applications/routes/application-session.handler'
import { computerAppHandler } from '../../applications/routes/computer-apps.handler'
import { activateDomain, checkProof } from '../../applications/services/application-domain.service'
import type { AppRuntime } from '../../applications/services/computer-app-runtime'
import {
  cancelTurn,
  enqueueTurn,
  listTurns,
  pendingTurns,
} from '../../projects/services/project-agent.service'
import { snapshotRow } from '../../storage/services/sandbox-workspace.service'
import { admits, lockOwner, preflight } from '../../storage/services/workspace-quota.service'
import { cloudGrants } from '../services/cloud-grants'
import {
  accessRequest,
  createComputerToolHandler,
  issueAccess,
} from '../services/computer-access.service'
import { resources, studioComputerBusy } from '../services/computer-control.service'
import { planDrive, reserveDrive } from '../services/computer-drive-plan'
import { applyCommand } from '../services/workstation.service'
import { privateHomeControl } from './private-home.handler'

const launchOptions = { launch: z.boolean().optional(), spec: runtimeSpec.optional() }
const create = z
  .union([
    createHosting
      .pick({ name: true })
      .extend({ ...launchOptions, template: starter.optional() })
      .strict(),
    z.object({ workspaceId: z.string().uuid().toLowerCase(), ...launchOptions }).strict(),
  ])
  .refine((v) => !v.spec || v.launch)
const startSpec = { ...standard, cpu: 1, idleMinutes: 30 }
const provision = createHosting.pick({ releaseId: true }).extend({ revision }).strict()

export function createComputerControlHandler(
  db: Database,
  allowed = process.env.SHADOW_SANDBOX_USERS ?? '',
  operators = process.env.SHADOW_HARNESS_USERS ?? '',
  catalog = harnessCatalog(),
  verifyProof = checkProof,
  library?: AppRuntime,
) {
  const h = new Hono()
  const { access, hosting, zone, routes, canRunCode, canPublish, canAccess, canLaunch } =
    cloudGrants(allowed, operators)
  if (library) h.route('/apps', computerAppHandler(db, library, canPublish))
  const native = computerAgentRelease(catalog)
  const canAgent = (id: string) =>
    !!native && hosting.has(id) && canRunCode(id) && !!workspaceBucket()
  const releases = [...catalog.values()]
    .filter((r) => agentHarness(r)?.standalone)
    .map((r) => r.releaseId)
  // Worker tool calls authenticate with a leased Studio Bearer token and carry
  // bounded 1 MiB file/screenshot payloads, so mount before user JWT & 32 KiB limits.
  h.route('/', createComputerToolHandler(db, routes, canAccess))
  h.use('*', authMiddleware)
  h.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    if (c.get('actor').kind !== 'user') return c.json({ error: 'sandbox_disabled' }, 403)
    await next()
  })
  h.use('*', bodyLimit({ maxSize: 32768 }))
  h.onError((err, c) => {
    if (err instanceof WorkspaceStorageError) return c.json({ error: 'storage_error' }, 503)
    throw err
  })
  h.get('/', async (c) => {
    const page = resourcePage(c.req.queries(), z.string().uuid())
    if (!page) return c.json({ error: 'invalid_request' }, 400)
    const owner = c.get('user').userId
    const canHost = access.has(owner) && hosting.has(owner)
    const view = await db.transaction((tx) => resources(tx, owner, canHost, page), {
      isolationLevel: 'repeatable read',
      accessMode: 'read only',
    })
    return c.json({
      canHost,
      canAgent: canAgent(owner),
      canAccess: canAccess(owner),
      canLaunch: canLaunch(owner),
      canPublish: canPublish(owner),
      ...(access.has(owner) && library?.enabled(owner) && { appLibrary: true }),
      canRunCode: canRunCode(owner),
      releases: canHost ? releases : [],
      usage: view.usage,
      next: view.next,
      computers: view.computers.map(({ hosting, ...item }) => {
        if (!hosting) return { ...item, hosting: null }
        const { host, ...details } = hosting
        const summary = hostingView(host)
        return {
          ...item,
          hosting: {
            ...summary,
            ...details,
            ready: summary.ready && details.placement === 'assigned',
          },
        }
      }),
    })
  })
  h.post('/', async (c) => {
    const userId = c.get('user').userId
    const requestKey = c.req.header('Idempotency-Key')
    const parsed = create.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success || !requestKey || !/^[a-zA-Z0-9._:-]{1,128}$/.test(requestKey))
      return c.json({ error: 'invalid_request' }, 400)
    const data = parsed.data
    const requestDigest = createHash('sha256').update(JSON.stringify(data)).digest('hex')
    return db.transaction(async (tx) => {
      const sameKey = and(eq(computers.userId, userId), eq(computers.requestKey, requestKey))
      // A replay must work even if the object store is unavailable. Recheck
      // after preparation in case another request published the same key.
      const storage =
        'name' in data &&
        (!data.launch || canLaunch(userId)) &&
        !(await tx.select({ id: computers.id }).from(computers).where(sameKey)).length
          ? await encodeSnapshot(userId, starterFiles(data.template))
          : undefined
      const verified = storage && (await preflight(tx, userId, storage))
      await lockOwner(tx, userId)
      const [prior] = await tx
        .select({
          id: computers.id,
          workspaceId: computers.workspaceId,
          requestDigest: computers.requestDigest,
          destroyedAt: computers.destroyedAt,
        })
        .from(computers)
        .where(sameKey)
      if (prior?.destroyedAt) return c.json({ error: 'destroyed' }, 410)
      if (prior)
        return prior.requestDigest === requestDigest
          ? c.json({ id: prior.id, workspaceId: prior.workspaceId })
          : c.json({ error: 'key_conflict' }, 409)
      if (data.launch && !canLaunch(userId)) return c.json({ error: 'runtime_disabled' }, 403)
      const plan = data.launch ? await planDrive(tx, userId, data.spec ?? startSpec, routes) : null
      if (plan && 'error' in plan) return c.json({ error: plan.error }, 409)
      const workspaceId = 'workspaceId' in data ? data.workspaceId : randomUUID()
      if ('name' in data) {
        if (!storage || !verified || !(await admits(tx, userId, storage, 'sandbox', verified)))
          return c.json({ error: 'limit' }, 413)
        await tx
          .insert(snapshots)
          .values({ workspaceId, userId, name: data.name, revision: 1, ...storage })
      } else {
        if (!(await snapshotRow(tx, userId, workspaceId)))
          return c.json({ error: 'not_found' }, 404)
        const [used] = await tx
          .select({ id: computers.id })
          .from(computers)
          .where(
            and(
              eq(computers.userId, userId),
              eq(computers.workspaceId, workspaceId),
              isNull(computers.destroyedAt),
            ),
          )
        if (used) return c.json({ error: 'workspace_in_use' }, 409)
      }
      const id = randomUUID()
      await tx
        .insert(computers)
        .values({ id, userId, publicId: 'managed-' + id, workspaceId, requestKey, requestDigest })
      if (data.launch)
        await tx.insert(workstations).values({
          computerId: id,
          ...(data.spec ?? startSpec),
          privateDriveId: plan?.disk,
          desired: 'running',
          phase: 'starting',
        })
      if (plan) await reserveDrive(tx, plan, id, userId, workspaceId)
      return c.json({ id, workspaceId }, 201)
    })
  })
  h.on('POST', ['/:id/actions', '/:id/agent/actions'], async (c) => {
    const agent = c.req.path.endsWith('/agent/actions')
    const userId = c.get('user').userId
    const id = c.req.param('id')
    const parsed = computerAction.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success || !z.string().uuid().safeParse(id).success)
      return c.json({ error: 'invalid_request' }, 400)
    const data = parsed.data
    if (!access.has(userId) && (agent || data.action !== 'destroy'))
      return c.json({ error: 'sandbox_disabled' }, 403)
    return db.transaction(async (tx) => {
      const [computer] = await tx
        .select()
        .from(computers)
        .where(and(eq(computers.id, id), eq(computers.userId, userId)))
        .for('update')
      if (!computer?.workspaceId) return c.json({ error: 'not_found' }, 404)
      if (computer.destroyedAt) return c.json({ error: 'destroyed' }, 410)
      const [machine] = await tx
        .select()
        .from(workstations)
        .where(eq(workstations.computerId, id))
        .for('update')
      if (agent && ((!machine && !computer.agentEnabled) || data.action === 'destroy'))
        return c.json({ error: 'invalid_agent_action' }, 409)
      if (machine && !agent) {
        if (machine.generation !== data.generation)
          return c.json({ error: 'stale_generation' }, 409)
        if (data.action !== 'destroy') {
          if (!canLaunch(userId) && data.action !== 'stop')
            return c.json({ error: 'runtime_disabled' }, 403)
          if (!(await applyCommand(tx, machine, data)))
            return c.json({ error: 'invalid_transition' }, 409)
          return c.json({ id, generation: machine.generation + 1, action: data.action }, 202)
        }
        // Previous clients promise to keep the workspace. A development
        // drive is separate and must be explicitly included in the confirmation.
        if (machine.privateDriveId && data.deleteDrive !== true)
          return c.json({ error: 'drive_confirmation_required' }, 409)
        if (machine.phase !== 'stopped' || machine.token)
          return c.json({ error: 'not_stopped' }, 409)
      }
      if (computer.hostingId && !hosting.has(userId))
        return c.json({ error: 'hosting_disabled' }, 403)
      const [host] = computer.hostingId
        ? await tx
            .select()
            .from(hostings)
            .where(and(eq(hostings.id, computer.hostingId), eq(hostings.userId, userId)))
            .for('update')
        : []
      if (computer.hostingId && !host) return c.json({ error: 'not_found' }, 404)
      if (host) {
        const [studio] =
          await tx.execute(sql`select 1 from cloud_studio_hostings where hosting_id=${host.id}
          and (revoked_at is not null or ${data.action} in ('destroy','resize'))`)
        if (studio) return c.json({ error: 'project_agent_managed' }, 409)
      }
      if ((!machine || agent) && (host?.generation ?? 0) !== data.generation)
        return c.json({ error: 'stale_generation' }, 409)
      const [lease] = host
        ? await tx
            .select({ id: harnessLeases.hostingId })
            .from(harnessLeases)
            .where(eq(harnessLeases.hostingId, host.id))
        : []
      const offline =
        !host || (!host.daemon && !lease && host.phase === 'stopped' && host.desired === 'stopped')
      const generation = data.generation + 1
      if (
        computer.agentEnabled &&
        ['stop', 'sleep', 'destroy'].includes(data.action) &&
        (await pendingTurns(tx, id))
      )
        return c.json({ error: 'agent_busy' }, 409)
      if (data.action === 'destroy') {
        if (computer.app) return c.json({ error: 'app_published' }, 409)
        if (!offline) return c.json({ error: 'not_stopped' }, 409)
        if (await studioComputerBusy(tx, id)) return c.json({ error: 'project_agent_managed' }, 409)
        // Keep the original receipt and workspace. Never cascade into other jobs.
        await lockOwner(tx, userId)
        const [busy] = await tx
          .select({ id: sandboxJobs.id })
          .from(sandboxJobs)
          .where(
            and(
              eq(sandboxJobs.userId, userId),
              inArray(sandboxJobs.status, ['queued', 'running']),
              sql`lower(${sandboxJobs.workspace}->>'workspaceId')=${computer.workspaceId}`,
            ),
          )
          .limit(1)
        if (busy) return c.json({ error: 'active_jobs' }, 409)
        await tx
          .update(computers)
          .set({ destroyedAt: sql`now()`, hostingId: null, seedRevision: null })
          .where(eq(computers.id, id))
        await tx.delete(agentTriggers).where(eq(agentTriggers.computerId, id))
        if (machine) await tx.delete(workstations).where(eq(workstations.computerId, id))
        if (host) {
          await tx
            .delete(harnessCheckpoints)
            .where(
              and(eq(harnessCheckpoints.hostingId, host.id), eq(harnessCheckpoints.userId, userId)),
            )
          await tx.delete(hostingRevisions).where(eq(hostingRevisions.hostingId, host.id))
          await tx.delete(hostings).where(eq(hostings.id, host.id))
        }
        return c.json({ id, generation, action: data.action })
      }
      if (!host) return c.json({ error: 'hosting_required' }, 409)
      if (data.action === 'restart') return c.json({ error: 'runtime_required' }, 409)
      if (data.action === 'resize') {
        if (!offline) return c.json({ error: 'not_stopped' }, 409)
        await tx
          .update(hostings)
          .set({ ...data.spec, generation })
          .where(eq(hostings.id, host.id))
        return c.json({ id, generation, action: data.action })
      }
      const starting = data.action === 'start' || data.action === 'wake'
      if (starting) {
        if (computer.agentEnabled && !canAgent(userId))
          return c.json({ error: 'agent_disabled' }, 403)
        if (!offline || host.sleeping !== (data.action === 'wake'))
          return c.json({ error: 'invalid_transition' }, 409)
        const [version] = await tx
          .select()
          .from(hostingRevisions)
          .where(
            and(
              eq(hostingRevisions.hostingId, host.id),
              eq(hostingRevisions.revision, host.revision),
            ),
          )
        if (
          !version ||
          !approved(catalog, version.release) ||
          (computer.agentEnabled && version.release.releaseId !== native?.releaseId)
        )
          return c.json({ error: 'release_revoked' }, 409)
      } else if (data.action === 'sleep' && host.desired !== 'running')
        return c.json({ error: 'invalid_transition' }, 409)
      const released = !host.daemon && !lease
      await tx
        .update(hostings)
        .set({
          generation,
          sleeping: data.action === 'sleep',
          desired: starting
            ? 'running'
            : data.action === 'sleep' && !released
              ? 'draining'
              : 'stopped',
          phase: starting ? 'starting' : released ? 'stopped' : 'draining',
          lastActiveAt: null,
          heartbeatAt: null,
          nextCheck: sql`now()`,
          failures: 0,
        })
        .where(eq(hostings.id, host.id))
      return c.json({ id, generation, action: data.action }, 202)
    })
  })

  // Only inventory, stopped computer creation and owner cleanup are standard
  // account operations. Runtime and agent endpoints require execution grants.
  h.use('*', async (c, next) => {
    if (!access.has(c.get('user').userId)) {
      if (c.req.method === 'GET' && c.req.path.endsWith('/rooms')) return c.json({ rooms: [] })
      return c.json({ error: 'sandbox_disabled' }, 403)
    }
    await next()
  })
  h.route(
    '/',
    createTriggerHandler(db, (id) => (canAgent(id) ? native : undefined)),
  )
  h.route('/', createApplicationApprovalHandler(db, canAgent))
  h.route('/', privateHomeControl(db))
  h.route(
    '/',
    studioBotControl(db, catalog, (user) => hosting.has(user) && canRunCode(user)),
  )
  h.put('/:id/runtime', async (c) => {
    const userId = c.get('user').userId
    if (!canLaunch(userId)) return c.json({ error: 'runtime_disabled' }, 403)
    const id = c.req.param('id')
    const data = z
      .object({ spec: runtimeSpec.optional() })
      .strict()
      .safeParse(await c.req.json().catch(() => null))
    if (!data.success || !z.string().uuid().safeParse(id).success)
      return c.json({ error: 'invalid_request' }, 400)
    return db.transaction(async (tx) => {
      const [project] = await tx
        .select()
        .from(computers)
        .where(and(eq(computers.id, id), eq(computers.userId, userId)))
        .for('update')
      if (!project?.workspaceId) return c.json({ error: 'not_found' }, 404)
      if (project.destroyedAt) return c.json({ error: 'destroyed' }, 410)
      const [prior] = await tx.select().from(workstations).where(eq(workstations.computerId, id))
      if (prior) return c.json({ id, generation: prior.generation })
      if (project.hostingId && !project.agentEnabled) {
        const [host] = await tx
          .select()
          .from(hostings)
          .where(eq(hostings.id, project.hostingId))
          .for('update')
        if (!host || host.phase !== 'stopped' || host.desired !== 'stopped' || host.daemon)
          return c.json({ error: 'not_stopped' }, 409)
      }
      const plan =
        project.hostingId || project.agentEnabled
          ? null
          : await planDrive(tx, userId, data.data.spec ?? startSpec, routes, id)
      if (plan && 'error' in plan) return c.json({ error: plan.error }, 409)
      await tx.insert(workstations).values({
        computerId: id,
        ...(data.data.spec ?? startSpec),
        privateDriveId: plan?.disk,
        desired: 'running',
        phase: 'starting',
      })
      if (plan) await reserveDrive(tx, plan, id, userId, project.workspaceId)
      return c.json({ id, generation: 1 }, 201)
    })
  })
  h.on(['PUT', 'POST'], ['/:id/agent', '/:id/turns'], async (c) => {
    const userId = c.get('user').userId
    if (!native || !canAgent(userId)) return c.json({ error: 'agent_disabled' }, 403)
    const id = c.req.param('id')
    const send = c.req.path.endsWith('/turns')
    if (send !== (c.req.method === 'POST')) return c.json({ error: 'method' }, 405)
    const payload = await c.req.json().catch(() => null)
    const parsed = send
      ? turnInput.safeParse(payload)
      : z
          .object({ revision })
          .strict()
          .transform(({ revision }) => ({
            revision,
            text: undefined,
            clientId: undefined,
          }))
          .safeParse(payload)
    if (!parsed.success || !z.string().uuid().safeParse(id).success)
      return c.json({ error: 'invalid_request' }, 400)
    const data = parsed.data
    const result = await db.transaction((tx) =>
      enqueueTurn(
        tx,
        userId,
        id,
        native,
        data.revision,
        data.text !== undefined && data.clientId !== undefined
          ? { text: data.text, clientId: data.clientId, origin: 'project' }
          : undefined,
      ),
    )
    if (result.error)
      return c.json(
        { error: result.error },
        result.error === 'not_found' ? 404 : result.error === 'queue_full' ? 429 : 409,
      )
    return c.json(result, result.replayed ? 200 : 202)
  })
  h.get('/:id/turns', async (c) => {
    const userId = c.get('user').userId,
      id = c.req.param('id'),
      before = c.req.query('before')
    if (
      !z.string().uuid().safeParse(id).success ||
      !z.string().uuid().optional().safeParse(before).success
    )
      return c.json({ error: 'invalid_request' }, 400)
    const result = await listTurns(db, userId, id, before)
    return result ? c.json(result) : c.json({ error: 'not_found' }, 404)
  })
  h.post('/:id/turns/:turnId/cancel', async (c) => {
    const userId = c.get('user').userId,
      id = c.req.param('id'),
      turnId = c.req.param('turnId')
    if (![id, turnId].every((v) => z.string().uuid().safeParse(v).success))
      return c.json({ error: 'invalid_request' }, 400)
    const result = await db.transaction((tx) => cancelTurn(tx, userId, id, turnId))
    if (!result) return c.json({ error: 'not_found' }, 404)
    return result.error ? c.json({ error: result.error }, 409) : c.json(result)
  })
  h.put('/:id/hosting', async (c) => {
    const userId = c.get('user').userId
    if (!hosting.has(userId)) return c.json({ error: 'hosting_disabled' }, 403)
    const id = c.req.param('id')
    const data = provision.safeParse(await c.req.json().catch(() => null))
    if (!data.success || !z.string().uuid().safeParse(id).success)
      return c.json({ error: 'invalid_request' }, 400)
    const { revision, releaseId } = data.data
    const release = catalog.get(releaseId)
    if (!release || !releases.includes(releaseId)) return c.json({ error: 'unknown_release' }, 400)
    return db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(computers)
        .where(and(eq(computers.id, id), eq(computers.userId, userId)))
        .for('update')
      if (!row?.workspaceId) return c.json({ error: 'not_found' }, 404)
      if (row.destroyedAt) return c.json({ error: 'destroyed' }, 410)
      if (row.agentEnabled) return c.json({ error: 'project_agent_managed' }, 409)
      if (await studioComputerBusy(tx, id)) return c.json({ error: 'project_agent_managed' }, 409)
      if (row.hostingId) {
        const [first] = await tx
          .select()
          .from(hostingRevisions)
          .where(
            and(eq(hostingRevisions.hostingId, row.hostingId), eq(hostingRevisions.revision, 1)),
          )
        return first?.release.releaseId === releaseId && row.seedRevision === revision
          ? c.json({ hostingId: row.hostingId })
          : c.json({ error: 'hosting_in_use' }, 409)
      }
      await lockOwner(tx, userId)
      const head = await snapshotRow(tx, userId, row.workspaceId)
      if (!head || head.revision !== revision) return c.json({ error: 'stale_workspace' }, 409)
      const hostingId = randomUUID()
      await tx.insert(hostings).values({ id: hostingId, userId, name: head.name, ...standard })
      await tx.insert(hostingRevisions).values({ hostingId, revision: 1, release })
      await tx
        .update(computers)
        .set({ hostingId, seedRevision: revision })
        .where(eq(computers.id, id))
      return c.json({ hostingId }, 201)
    })
  })
  // A migrated account cannot create a second, machine-wide deployment that
  // would receive its entire workspace. Legacy routes remain available for cleanup.
  h.use('/:id/app', async (c, next) => {
    if (c.req.method !== 'DELETE' && library?.enabled(c.get('user').userId))
      return c.json({ error: 'use_app_library' }, 409)
    await next()
  })
  h.on(['PUT', 'POST', 'DELETE'], '/:id/app/domain', async (c) => {
    const userId = c.get('user').userId
    const id = c.req.param('id')
    const method = c.req.method
    if (method !== 'DELETE' && !canPublish(userId))
      return c.json({ error: 'publishing_disabled' }, 403)
    const input = z
      .object({
        generation: appGeneration,
        domain: z.string().trim().toLowerCase().min(1).max(210),
      })
      .strict()
      .safeParse(await c.req.json().catch(() => null))
    if (!z.string().uuid().safeParse(id).success || !input.success)
      return c.json({ error: 'invalid_request' }, 400)
    const { generation, domain } = input.data
    if (method !== 'DELETE') {
      try {
        customDomain(domain, zone)
      } catch {
        return c.json({ error: 'domain_disabled' }, 400)
      }
    }
    const owned = and(
      eq(computers.id, id),
      eq(computers.userId, userId),
      eq(computers.appGeneration, generation),
      isNull(computers.destroyedAt),
      isNotNull(computers.app),
    )
    if (method === 'POST') {
      const [row] = await db
        .select({ token: computers.appAliasToken })
        .from(computers)
        .where(and(owned, eq(computers.appAlias, domain)))
      if (!row?.token) return c.json({ error: 'stale_domain' }, 409)
      if (!(await verifyProof(domain, row.token))) return c.json({ error: 'dns_unverified' }, 422)
      const result = await activateDomain(db, id, domain, row.token, generation)
      return result
        ? c.json({ name: domain, challenge: row.token, ...result })
        : c.json({ error: 'domain_conflict' }, 409)
    }
    const remove = method === 'DELETE'
    const [row] = await db
      .update(computers)
      .set({
        appAlias: remove ? null : domain,
        appAliasToken: remove ? null : 'shadow=' + randomUUID(),
        appAliasUntil: null,
      })
      .where(and(owned, remove ? eq(computers.appAlias, domain) : isNull(computers.appAlias)))
      .returning({
        name: computers.appAlias,
        challenge: computers.appAliasToken,
        verifiedUntil: computers.appAliasUntil,
      })
    return row ? c.json(row) : c.json({ error: 'stale_domain' }, 409)
  })
  h.get('/:id/app/logs', async (c) => {
    const id = c.req.param('id')
    if (!z.string().uuid().safeParse(id).success) return c.json({ error: 'invalid_request' }, 400)
    const [row] = await db
      .select({ logs: computers.appLogs })
      .from(computers)
      .where(
        and(
          eq(computers.id, id),
          eq(computers.userId, c.get('user').userId),
          isNull(computers.destroyedAt),
        ),
      )
    c.header('Cache-Control', 'no-store')
    return row ? c.json(row) : c.json({ error: 'not_found' }, 404)
  })
  h.on(['PUT', 'DELETE', 'POST'], '/:id/app', async (c) => {
    const userId = c.get('user').userId
    const id = c.req.param('id')
    const remove = c.req.method === 'DELETE'
    if (!remove && !canPublish(userId)) return c.json({ error: 'publishing_disabled' }, 403)
    const payload = await c.req.json().catch(() => null)
    const parsed =
      c.req.method === 'POST'
        ? z
            .object({ generation: appGeneration, rollbackTo: appGeneration })
            .strict()
            .safeParse(payload)
        : remove
          ? z
              .object({ generation: appGeneration })
              .strict()
              .transform(({ generation }) => ({
                generation,
                entry: undefined,
              }))
              .safeParse(payload)
          : publishApp.safeParse(payload)
    if (!parsed.success || !z.string().uuid().safeParse(id).success)
      return c.json({ error: 'invalid_request' }, 400)
    const data = parsed.data
    return db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(computers)
        .where(
          and(eq(computers.id, id), eq(computers.userId, userId), isNull(computers.destroyedAt)),
        )
        .for('update')
      if (!row?.workspaceId) return c.json({ error: 'not_found' }, 404)
      if (row.appGeneration !== data.generation) return c.json({ error: 'stale_generation' }, 409)
      await lockOwner(tx, userId)
      let app = null
      let appEnv = row.appEnv
      if ('rollbackTo' in data) {
        const release = [row.appActive, ...row.appHistory].find(
          (r) => r?.generation === data.rollbackTo,
        )
        if (!release || !row.app) return c.json({ error: 'unknown_release' }, 409)
        if (!(await snapshotRow(tx, userId, row.workspaceId, release.revision)))
          return c.json({ error: 'missing_snapshot' }, 409)
        app = { entry: release.entry, revision: release.revision, domain: appHost(row.id, zone) }
      } else if (data.entry !== undefined) {
        const head = await snapshotRow(tx, userId, row.workspaceId)
        if (!head || head.revision !== data.revision)
          return c.json({ error: 'stale_workspace' }, 409)
        const entry = appEntry(head.manifest?.entries ?? head.files ?? [], data.entry)
        if (!entry) return c.json({ error: 'missing_entry' }, 400)
        if (data.env) {
          try {
            appEnv = updateEnv(row.id, appEnv, data.env)
          } catch (error) {
            return error instanceof z.ZodError
              ? c.json({ error: 'invalid_environment' }, 400)
              : c.json({ error: 'environment_unavailable' }, 503)
          }
        }
        app = { entry, revision: data.revision, domain: appHost(row.id, zone) }
      }
      const generation = row.appGeneration + 1
      await tx
        .update(computers)
        .set({
          app,
          appGeneration: generation,
          appEnv: remove ? null : appEnv,
          appFailed: null,
          ...(remove
            ? {
                appHeartbeat: null,
                appNode: null,
                appToken: null,
                appUntil: null,
                appActive: null,
                appHistory: [],
                appLogs: [],
                appAlias: null,
                appAliasToken: null,
                appAliasUntil: null,
                appActiveEnv: null,
              }
            : {}),
        })
        .where(eq(computers.id, id))
      return c.json({ generation, app }, 202)
    })
  })
  h.post('/:id/access', async (c) => {
    const owner = c.get('user').userId
    if (!canAccess(owner)) return c.json({ error: 'access_disabled' }, 403)
    const id = c.req.param('id')
    const parsed = accessRequest.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success || !z.string().uuid().safeParse(id).success)
      return c.json({ error: 'invalid_request' }, 400)
    const ticket = await issueAccess(db, owner, id, parsed.data, routes)
    return ticket ? c.json(ticket, 201) : c.json({ error: 'access_unavailable' }, 409)
  })
  return h
}
