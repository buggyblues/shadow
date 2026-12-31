import { createHash, createHmac, randomUUID } from 'node:crypto'
import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import { appReceipts, computerApps as apps, cloudComputers as computers } from '../../../db/schema'
import type { ComputerApplication } from '../../../db/schema/computer-apps'
import { applicationZone, customDomain } from '../../../lib/application-contract'
import { updateEnv } from '../../../lib/application-env'
import {
  type AppAccess,
  type AppBuild,
  type AppChange,
  type AppIntent,
  type AppQuery,
  type AppSource,
  type NewApplication,
  rejectApp,
} from '../../../lib/computer-apps'
import { checkProof } from './application-domain.service'
import { type AppRuntime, appOrigin, defaultHost } from './computer-app-runtime'
import { readSnapshot } from '../../storage/services/sandbox-workspace.service'
import {
  lockOwner,
  type WorkspaceTransaction,
} from '../../storage/services/workspace-quota.service'

type Store = Pick<Database, 'select' | 'execute'>
export const myApp = (id: string, user: string) => and(eq(apps.id, id), eq(apps.userId, user))
const now = sql`clock_timestamp()`
const liveComputer = (computerId: string, user: string) =>
  and(eq(computers.id, computerId), eq(computers.userId, user), isNull(computers.destroyedAt))

async function selectSource(
  tx: WorkspaceTransaction,
  user: string,
  computerId: string,
  data: AppSource,
) {
  const [pc] = await tx
    .select({ workspace: computers.workspaceId })
    .from(computers)
    .where(liveComputer(computerId, user))
    .for('share')
  if (!pc?.workspace) return rejectApp('source_missing', 404)
  await lockOwner(tx, user)
  const source = await readSnapshot(tx, user, pc.workspace)
  if (!source || source.revision !== data.revision) return rejectApp('stale_workspace')
  const names = [data.entry, ...data.include]
  if (new Set(names).size !== names.length) return rejectApp('invalid_source', 400)
  const all = new Map(source.files.map((f) => [f.name, f.content]))
  const selected: Record<string, string> = Object.create(null)
  let bytes = 0
  for (const name of names) {
    const content = all.get(name)
    if (
      content === undefined ||
      content.includes('\0') ||
      Buffer.from(content).toString() !== content
    )
      return rejectApp('invalid_source', 400)
    bytes += Buffer.byteLength(name) + Buffer.byteLength(content)
    selected[name] = content
  }
  if (bytes > 96 * 1024) return rejectApp('release_too_large', 413)
  return { sourceName: source.name, files: selected }
}

function release(data: AppSource, version: number, from?: number): AppBuild {
  return {
    entry: data.entry,
    include: data.include,
    revision: data.revision,
    version,
    createdAt: new Date().toISOString(),
    ...(from ? { from } : {}),
  }
}

async function visibility(
  tx: WorkspaceTransaction,
  owner: string,
  computer: string,
  access: AppAccess,
) {
  const projectKey = access.scope === 'project' ? access.projectId : null
  if (projectKey) {
    const [link] = await tx.execute(sql`select 1 from project_computers c
    join studio_service_access_v1 a on a.actor_id=c.user_id::text and a.project_key=c.project_key
    join cloud_computers pc on pc.id=c.computer_id and pc.user_id=c.user_id and pc.destroyed_at is null
    where c.user_id=${owner}::uuid and c.computer_id=${computer}::uuid and c.project_key=${projectKey} for share of c,pc`)
    if (!link) return rejectApp('project_unavailable', 403)
  }
  return { audience: access.scope, projectKey }
}

export async function linkedAppProjects(db: Store, user: string, id: string, query = '') {
  return [
    ...(await db.execute<{
      id: string
      name: string
    }>(sql`select c.project_key as id, a.name from project_computers c
 join studio_service_access_v1 a on a.actor_id=c.user_id::text and a.project_key=c.project_key
 join cloud_computers pc on pc.id=c.computer_id and pc.user_id=c.user_id and pc.destroyed_at is null
 where c.user_id=${user}::uuid and c.computer_id=${id}::uuid and strpos(lower(a.name||' '||c.project_key),lower(${query}))>0
 order by a.name,c.project_key limit 100`)),
  ]
}

export function describeApp(row: ComputerApplication, runtime: AppRuntime, source: boolean) {
  const origin = appOrigin(runtime, row)
  return {
    id: row.id,
    computerId: row.computerId,
    sourceName: row.sourceName,
    source,
    name: row.name,
    generation: row.generation,
    version: row.version,
    phase: row.phase,
    serving:
      row.phase === 'online' || !!(row.pending && 'serving' in row.pending && row.pending.serving),
    scope: row.audience,
    projectId: row.projectKey,
    active: row.active,
    history: row.history,
    issue: row.issue,
    envKeys: row.environment?.names ?? [],
    pending: row.pending && 'release' in row.pending ? row.pending.release : null,
    domain: defaultHost(runtime, row.id),
    origin,
    customDomain: row.alias
      ? {
          name: row.alias,
          challenge: row.challenge,
          verifiedUntil:
            origin === runtime.origin(row.alias)
              ? (row.verifiedUntil?.toISOString() ?? null)
              : null,
        }
      : null,
    createdAt: row.createdAt.toISOString(),
  }
}

export async function listComputerApps(
  db: Database,
  runtime: AppRuntime,
  user: string,
  query: AppQuery,
) {
  const { computerId, q, state, limit, offset } = query
  const where = and(
    eq(apps.userId, user),
    computerId ? eq(apps.computerId, computerId) : undefined,
    state === 'all'
      ? undefined
      : state === 'failed'
        ? sql`${apps.issue} is not null`
        : eq(apps.phase, state),
    q
      ? sql`strpos(lower(${apps.name}||' '||${apps.sourceName}||' '||coalesce(${apps.alias},'')||' app-'||${apps.id}::text||'.'||${runtime.zone}), lower(${q}))>0`
      : undefined,
  )
  return db.transaction(
    async (tx) => {
      const [stats] = await tx.select({ count: sql<number>`count(*)::int` }).from(apps).where(where)
      const rows = await tx
        .select({
          row: apps,
          source: sql<boolean>`${computers.workspaceId} is not null and ${computers.destroyedAt} is null`,
        })
        .from(apps)
        .innerJoin(
          computers,
          and(eq(computers.id, apps.computerId), eq(computers.userId, apps.userId)),
        )
        .where(where)
        .orderBy(desc(apps.createdAt), apps.id)
        .limit(limit)
        .offset(offset)
      return {
        total: stats?.count ?? 0,
        settings: {
          domains: !!process.env.SHADOW_APP_CUSTOM_ZONES?.trim(),
          variables: /^[a-f0-9]{64}$/i.test(process.env.SHADOW_APP_ENV_KEY ?? ''),
        },
        items: rows.map((r) => describeApp(r.row, runtime, r.source)),
      }
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  )
}

export async function getApp(db: Store, runtime: AppRuntime, user: string, id: string) {
  const [row] = await db.select().from(apps).where(myApp(id, user))
  if (!row) return rejectApp('not_found', 404)
  const [pc] = await db
    .select({ id: computers.workspaceId })
    .from(computers)
    .where(liveComputer(row.computerId, user))
  return describeApp(row, runtime, !!pc?.id)
}

function credentials(
  id: string,
  old: ComputerApplication['environment'],
  changes?: Record<string, string | null>,
) {
  if (!changes) return old
  try {
    return updateEnv(id, old, changes)
  } catch {
    return rejectApp('invalid_environment', 400)
  }
}

type Patch = Partial<typeof apps.$inferInsert>
async function aliasPatch(
  tx: WorkspaceTransaction,
  runtime: AppRuntime,
  row: ComputerApplication,
  action: 'bind' | 'verify' | 'unbind',
  value: string,
) {
  let name: string
  try {
    name = action === 'unbind' ? applicationZone(value) : customDomain(value, runtime.zone)
  } catch {
    return rejectApp('invalid_domain', 400)
  }
  if (action === 'bind') {
    if (row.alias) return rejectApp('domain_conflict')
    return { alias: name, challenge: 'ninoid=' + randomUUID(), verifiedUntil: null }
  }
  if (!row.alias || row.alias !== name || !row.challenge) return rejectApp('stale_generation')
  if (action === 'unbind') return { alias: null, challenge: null, verifiedUntil: null }
  if (!(await checkProof(name, row.challenge))) return rejectApp('domain_unverified')
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'app-alias:' + name},0))`)
  await tx
    .update(apps)
    .set({ verifiedUntil: null })
    .where(and(eq(apps.alias, name), sql`${apps.verifiedUntil}<=clock_timestamp()`))
  const [reserved] =
    await tx.execute(sql`select 1 from cloud_computer_apps where alias=${name} and verified_until>clock_timestamp() and id<>${row.id}::uuid
 union all select 1 from cloud_computers where app_alias=${name} and app_alias_until>clock_timestamp() limit 1`)
  if (reserved) return rejectApp('domain_conflict')
  return { verifiedUntil: new Date(Date.now() + 86400000) }
}

async function change(
  tx: WorkspaceTransaction,
  runtime: AppRuntime,
  row: ComputerApplication,
  data: AppChange,
): Promise<Patch> {
  const { userId, computerId, id } = row
  if (data.generation !== row.generation) return rejectApp('stale_generation')
  if (row.pending) return rejectApp('deploying')
  const epoch = row.accessEpoch + 1
  const key = data.requestId
  const next = row.version + 1
  switch (data.action) {
    case 'access':
      return { ...(await visibility(tx, userId, computerId, data.access)), accessEpoch: epoch }
    case 'bind':
    case 'verify':
    case 'unbind':
      return {
        ...(await aliasPatch(tx, runtime, row, data.action, data.domain)),
        accessEpoch: epoch,
      }
    case 'stop':
      if (data.confirm !== id || row.phase === 'offline') return rejectApp('invalid_transition')
      return { phase: 'stopping', pending: { key, action: 'stop' }, accessEpoch: epoch }
    case 'delete':
      if (data.confirm !== id || !['offline', 'failed'].includes(row.phase))
        return rejectApp('stop_required')
      return { phase: 'deleting', pending: { key, action: 'delete' }, accessEpoch: epoch }
    case 'configure': {
      if (row.phase !== 'online' || !row.active || !Object.keys(data.env).length)
        return rejectApp('invalid_transition')
      return {
        phase: 'publishing',
        issue: null,
        pending: {
          key,
          action: 'rollback',
          serving: true,
          release: release(row.active, next, row.active.version),
          environment: credentials(id, row.environment, data.env),
        },
      }
    }
    case 'start':
    case 'rollback': {
      const prior =
        data.action === 'start' ? row.active : row.history.find((r) => r.version === data.target)
      if (!prior || (data.action === 'start' && row.phase !== 'offline'))
        return rejectApp('invalid_transition')
      return {
        phase: 'publishing',
        issue: null,
        pending: {
          key,
          action: data.action,
          serving: row.phase === 'online',
          release: release(prior, next, prior.version),
          environment: row.environment,
        },
      }
    }
    case 'publish': {
      const source = await selectSource(tx, userId, computerId, data)
      const pending: AppIntent = {
        action: 'publish',
        key,
        serving: row.phase === 'online',
        release: release(data, next),
        files: source.files,
        environment: credentials(id, row.environment, data.env),
      }
      return { sourceName: source.sourceName, phase: 'publishing', issue: null, pending }
    }
  }
}

// Serialize just the admission check for this account. Starting an offline app
// competes for the same slot as a new app, even on another source computer.
async function reserveSlot(
  tx: WorkspaceTransaction,
  runtime: AppRuntime,
  user: string,
  ignore?: string,
) {
  const limit = await runtime.onlineLimit(user)
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${'app-admission:' + user},0))`,
  )
  const [used] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(apps)
    .where(
      and(
        eq(apps.userId, user),
        ignore ? sql`${apps.id}<>${ignore}::uuid` : undefined,
        sql`${apps.phase} in ('publishing','online','stopping')`,
      ),
    )
  if ((used?.n ?? 0) >= limit) return rejectApp('capacity', 429)
}

function fingerprint(path: string, data: NewApplication | AppChange) {
  const input = JSON.stringify([path, data])
  if ('env' in data && data.env) {
    const secret = process.env.SHADOW_APP_ENV_KEY
    if (!secret || !/^[0-9a-f]{64}$/i.test(secret)) return rejectApp('invalid_environment', 400)
    return createHmac('sha256', secret)
      .update('app-receipt-v1:' + input)
      .digest('hex')
  }
  return createHash('sha256').update(input).digest('hex')
}

export async function writeComputerApp(
  db: Database,
  runtime: AppRuntime,
  user: string,
  path: string,
  data: NewApplication | AppChange,
) {
  const digest = fingerprint(path, data)
  const key = data.requestId
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${'app-command:' + user + ':' + key},0))`,
    )
    const [seen] = await tx
      .select()
      .from(appReceipts)
      .where(and(eq(appReceipts.userId, user), eq(appReceipts.requestId, key)))
    if (seen) {
      if (seen.fingerprint !== digest) return rejectApp('conflict')
      return { id: seen.appId, generation: seen.generation, replayed: true }
    }
    let id: string, generation: number
    if ('action' in data) {
      const [row] = await tx.select().from(apps).where(myApp(path, user)).for('update')
      if (!row) return rejectApp('not_found', 404)
      const patch = await change(tx, runtime, row, data)
      if (patch.phase === 'publishing' && row.phase !== 'online')
        await reserveSlot(tx, runtime, user)
      id = row.id
      generation = row.generation + 1
      await tx
        .update(apps)
        .set({ ...patch, generation, updatedAt: now, ...(patch.pending ? { checkAt: now } : {}) })
        .where(myApp(id, user))
    } else {
      const source = await selectSource(tx, user, path, data)
      const [count] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(apps)
        .where(eq(apps.userId, user))
      if ((count?.n ?? 0) >= 500) return rejectApp('app_limit', 429)
      const access = await visibility(tx, user, path, data.access)
      id = randomUUID()
      generation = 1
      const created = await tx
        .insert(apps)
        .values({
          id,
          userId: user,
          computerId: path,
          name: data.name,
          sourceName: source.sourceName,
          ...access,
          phase: 'publishing',
          pending: {
            key,
            action: 'publish',
            release: release(data, 1),
            files: source.files,
            environment: credentials(id, null, data.env),
          },
        })
        .onConflictDoNothing()
        .returning({ id: apps.id })
      if (!created.length) return rejectApp('duplicate_app')
      await reserveSlot(tx, runtime, user, id)
    }
    await tx
      .insert(appReceipts)
      .values({ userId: user, requestId: key, appId: id, generation, fingerprint: digest })
    return { id, generation, replayed: false }
  })
}
