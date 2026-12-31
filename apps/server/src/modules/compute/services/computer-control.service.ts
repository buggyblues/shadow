import { and, desc, eq, gt, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import {
  computerDrives,
  cloudComputers as computers,
  hostings,
  sandboxJobs as jobs,
  harnessLeases as leases,
  sandboxSnapshots as snapshots,
  hostingRevisions as versions,
  workstations,
} from '../../../db/schema'
import { studioGrant } from '../../../lib/project-agent'
import type { Binding } from '../../../lib/workload-binding'
import { maxTransfer } from '../../../lib/workspace-limits'
import { usage } from '../../storage/services/workspace-quota.service'
import { fits, liveNodes, matchesIdentity } from './compute-capacity'
import { workstationFreshUntil } from './compute-fence'

type Store = Pick<Database, 'select' | 'execute'>
type SeedBinding = Pick<Binding, 'hostingId' | 'userId' | 'workspaceId' | 'revision'> &
  Partial<Pick<Binding, 'studio' | 'project' | 'agentId' | 'computerId' | 'computerAccess'>>
type Seed = {
  hostingId: string
  userId: string
  workspaceId: string | null
  revision: number | null
  projectId: string | null
  botId: string | null
  computerId: string | null
  computerAccess: 'isolated' | 'workspace' | 'desktop' | null
  valid: boolean
}

export async function computerSeeds(db: Pick<Database, 'execute'>, ids: string[]) {
  // Keep revoked and orphaned rows in the lookup. Otherwise a stale Studio
  // worker could be mistaken for an external, unmanaged Harness.
  const rows = ids.length
    ? await db.execute<Seed>(sql`
    select c.hosting_id as "hostingId",c.user_id as "userId",c.workspace_id as "workspaceId",
           c.seed_revision as revision,null::text as "projectId",null::text as "botId",
           null::uuid as "computerId",null::text as "computerAccess",
           c.destroyed_at is null as valid
      from cloud_computers c
     where ${inArray(sql`c.hosting_id`, ids)}
       and not exists(select from cloud_studio_hostings s where s.hosting_id=c.hosting_id)
    union all
    select s.hosting_id,s.user_id,c.workspace_id,s.revision,s.project_id,s.bot_id,
           s.computer_id,s.computer_access,
           s.revoked_at is null and c.id is not null and c.destroyed_at is null and h.id is not null
      from cloud_studio_hostings s
      left join cloud_computers c on c.id=s.computer_id and c.user_id=s.user_id
      left join cloud_hostings h on h.id=s.hosting_id and h.user_id=s.user_id
     where ${inArray(sql`s.hosting_id`, ids)}`)
    : []
  const seeds = new Map(rows.map((row) => [row.hostingId, row]))
  return (b: SeedBinding) => {
    const seed = seeds.get(b.hostingId.toLowerCase())
    if (!seed) return !b.studio
    return (
      seed.valid &&
      seed.userId === b.userId &&
      seed.workspaceId === b.workspaceId.toLowerCase() &&
      seed.revision === b.revision &&
      (seed.projectId === null
        ? !b.studio && b.computerId === undefined && b.computerAccess === undefined
        : b.studio === true &&
          seed.projectId === b.project &&
          seed.botId === b.agentId &&
          seed.computerId === b.computerId?.toLowerCase() &&
          seed.computerAccess === b.computerAccess)
    )
  }
}

// The calling transaction locks the computer. A revoked hosting may still
// be draining, hold the attached disk, or have an outstanding worker lease.
export async function studioComputerBusy(tx: Pick<Database, 'execute'>, computerId: string) {
  const [busy] = await tx.execute(sql`
    select 1 from cloud_studio_hostings s
    left join cloud_hostings h on h.id=s.hosting_id and h.user_id=s.user_id
    where (s.computer_id=${computerId} and (
      s.revoked_at is null or h.id is null or h.desired<>'stopped' or h.phase<>'stopped'
      or h.daemon is not null or exists(select from cloud_harness_leases l where l.hosting_id=s.hosting_id)
    ))
    or s.hosting_id=(select hosting_id from cloud_computers where id=${computerId})
    limit 1`)
  return !!busy
}

export function placement(
  desired: (typeof hostings.$inferSelect)['desired'],
  lease: boolean | null,
  eligible: number,
) {
  if (desired !== 'running') return desired
  if (lease === true) return 'assigned'
  if (lease === false) return 'recovering'
  return eligible ? 'queued' : 'unavailable'
}

async function scheduling(db: Store, userId: string, ids: string[]) {
  // Only aggregate capacity for this owner's exact release and lease identity.
  const rows = await db.execute<{
    id: string
    eligible: number
    available: number
    checkpoint: { revision: number; createdAt: string } | null
  }>(sql`
 with ${liveNodes}
 select h.id, capacity.*,
 (select json_build_object('revision',p.revision,'createdAt',p.created_at) from cloud_harness_checkpoints p
 where p.user_id=h.user_id and p.hosting_id=h.id and (l.identity is null or p.identity=l.identity)
 order by p.created_at desc,p.revision desc limit 1) as checkpoint
 from cloud_computers c join cloud_hostings h on h.id=c.hosting_id and h.user_id=c.user_id
 join cloud_hosting_revisions r on r.hosting_id=h.id and r.revision=h.revision
 left join cloud_harness_leases l on l.hosting_id=h.id
 cross join lateral (select h.id::text||':'||h.user_id::text||':'||(r.release->>'releaseId')||':'||(r.release->>'imageId') as key) k
 cross join lateral (select count(*)::int as eligible,(count(*) filter(where ${fits}))::int as available from live n
 where n.offers->>k.key is not null and ${matchesIdentity}) capacity
 where c.user_id=${userId} and c.destroyed_at is null and ${inArray(sql`h.id`, ids)}`)
  return new Map(rows.map((r) => [r.id, r]))
}

export async function resources(
  db: Store,
  userId: string,
  canHost: boolean,
  page: { limit: number; cursor?: string } = { limit: 100 },
) {
  const totals = await usage(db, userId)
  // Seek once for each visible computer, not once per historical revision.
  const head = db
    .select({
      workspaceId: snapshots.workspaceId,
      name: snapshots.name,
      revision: snapshots.revision,
      createdAt: snapshots.createdAt,
    })
    .from(snapshots)
    .where(and(eq(snapshots.userId, userId), eq(snapshots.workspaceId, computers.workspaceId)))
    .orderBy(desc(snapshots.revision))
    .limit(1)
    .as('head')
  const rows = await db
    .select({
      id: computers.id,
      app: computers.app,
      agentEnabled: computers.agentEnabled,
      appGeneration: computers.appGeneration,
      appHeartbeat: computers.appHeartbeat,
      envKeys: sql<string[]>`coalesce(${computers.appEnv}->'names','[]'::jsonb)`,
      alias: computers.appAlias,
      challenge: computers.appAliasToken,
      verifiedUntil: computers.appAliasUntil,
      active: computers.appActive,
      history: computers.appHistory,
      failed: computers.appFailed,
      until: computers.appUntil,
      workspaceId: head.workspaceId,
      name: head.name,
      revision: head.revision,
      createdAt: head.createdAt,
      seedRevision: computers.seedRevision,
      hostingId: computers.hostingId,
    })
    .from(computers)
    .crossJoinLateral(head)
    .where(
      and(
        eq(computers.userId, userId),
        isNull(computers.destroyedAt),
        isNotNull(computers.workspaceId),
        page.cursor ? gt(computers.workspaceId, page.cursor) : undefined,
      ),
    )
    .orderBy(computers.workspaceId)
    .limit(page.limit + 1)
  const workspaces = rows.slice(0, page.limit)
  const next = rows.length > page.limit ? workspaces[page.limit - 1]!.workspaceId : null
  const ids = workspaces.map((row) => row.id)
  const workspaceIds = workspaces.map((row) => row.workspaceId)
  const hostingIds = workspaces.flatMap((row) => (row.hostingId ? [row.hostingId] : []))
  const machines = ids.length
    ? await db
        .select({
          m: workstations,
          drive: {
            capacityMiB: computerDrives.capacityMiB,
            usedBytes: computerDrives.logicalBytes,
            entries: computerDrives.entries,
            maxEntries: computerDrives.maxEntries,
            savedAt: computerDrives.syncedAt,
            pending: computerDrives.pending,
          },
          valid: sql<boolean>`coalesce(${workstations.expiresAt}>case when ${workstations.phase}='ready' then ${workstationFreshUntil} else clock_timestamp() end,false)`,
        })
        .from(workstations)
        .leftJoin(
          computerDrives,
          and(
            eq(computerDrives.computerId, workstations.computerId),
            eq(computerDrives.diskId, workstations.privateDriveId),
            eq(computerDrives.userId, userId),
            sql`EXISTS (SELECT 1 FROM cloud_computers c WHERE c.id=${workstations.computerId}
              AND c.user_id=${computerDrives.userId} AND c.workspace_id=${computerDrives.workspaceId})`,
          ),
        )
        .where(inArray(workstations.computerId, ids))
    : []
  const runtimes = new Map(
    machines.map(({ m, drive, valid }) => {
      const {
        cpu,
        memoryMiB,
        diskMiB,
        idleMinutes,
        generation,
        desired,
        phase,
        issue,
        lastActiveAt,
        lastSyncAt,
      } = m
      return [
        m.computerId,
        {
          generation,
          desired,
          issue,
          lastActiveAt,
          lastSyncAt,
          spec: { cpu, memoryMiB, diskMiB, idleMinutes },
          ...(drive ? { drive: { ...drive, extendedLogins: m.driveLogins } } : {}),
          ready: valid && phase === 'ready' && desired === 'running' && m.epoch === generation,
          status:
            !valid && m.token ? 'recovering' : phase === 'starting' && !m.token ? 'queued' : phase,
        },
      ] as const
    }),
  )
  // A bounded index walk for the five newest jobs of each displayed
  // workspace, plus the owner's active queue. IN deduplicates their overlap.
  const recent = ids.length
    ? await db
        .select({
          id: jobs.id,
          workspace: jobs.workspace,
          status: jobs.status,
          task: jobs.task,
          createdAt: jobs.createdAt,
          writeStatus: jobs.writeStatus,
        })
        .from(jobs)
        .where(
          and(
            eq(jobs.userId, userId),
            sql`${jobs.id} in (
      with page as (select jsonb_array_elements_text(${JSON.stringify(workspaceIds)}::jsonb) as workspace_id)
      select j.id from page p cross join lateral (
        select id from cloud_sandbox_jobs where user_id=${userId} and workspace is not null
        and lower(workspace->>'workspaceId')=p.workspace_id order by created_at desc,id limit 5
      ) j
      union all
      select id from cloud_sandbox_jobs where user_id=${userId} and status in ('queued','running')
        and lower(workspace->>'workspaceId') in (select workspace_id from page)
    )`,
          ),
        )
        .orderBy(desc(jobs.createdAt), jobs.id)
    : []
  const byWorkspace = new Map<string, typeof recent>()
  for (const job of recent) {
    const id = job.workspace?.workspaceId.toLowerCase()
    if (!id) continue
    const list = byWorkspace.get(id) ?? []
    list.push(job)
    byWorkspace.set(id, list)
  }
  const capacity =
    canHost && hostingIds.length
      ? await scheduling(db, userId, hostingIds)
      : new Map<string, never>()
  const hosts = capacity.size
    ? await db
        .select({
          host: hostings,
          release: versions.release,
          expires: leases.expiresAt,
          live: sql<boolean | null>`${leases.expiresAt} > now()`,
        })
        .from(hostings)
        .innerJoin(
          versions,
          and(eq(versions.hostingId, hostings.id), eq(versions.revision, hostings.revision)),
        )
        .leftJoin(leases, eq(leases.hostingId, hostings.id))
        .where(and(eq(hostings.userId, userId), inArray(hostings.id, [...capacity.keys()])))
    : []
  const byHosting = new Map(hosts.map((row) => [row.host.id, row]))
  const grant = ids.length ? await studioGrant(db) : undefined
  const studioRows = ids.length
    ? await db.execute<{
        computerId: string
        projectId: string
        botId: string
        computerAccess: 'isolated' | 'workspace' | 'desktop'
        ready: boolean
        paused: boolean
        standby: boolean
      }>(sql`
      select s.computer_id as "computerId",
             s.project_id as "projectId",
             s.bot_id as "botId",
             s.computer_access as "computerAccess",
             (h.desired='stopped' and not h.sleeping and h.phase='stopped' and h.daemon is null and l.hosting_id is null) as paused,
             (h.sleeping and h.phase='stopped' and h.daemon is null and l.hosting_id is null) as standby,
             coalesce(
               ${canHost}
               and h.desired = 'running'
               and h.phase = 'ready'
               and h.observed_generation = h.generation
               and h.observed_revision = h.revision
               and h.heartbeat_at > now() - interval '30 seconds'
               and l.studio_credential_hash is not null
               and l.expires_at > now()
               and n.expires_at > now()
               and n.slots > 0
               and n.cpu >= h.cpu
               and n.memory_mib >= h.memory_mib
               and n.disk_mib >= h.disk_mib
               and n.studio->'users' @> jsonb_build_array(s.user_id::text)
               and (n.studio->'release' = r.release or n.studio->'rollouts' @> jsonb_build_array(r.release))
               and n.offers->>(h.id::text||':'||h.user_id::text||':'||(r.release->>'releaseId')||':'||(r.release->>'imageId')) = l.identity,
               false
             ) as ready
      from cloud_studio_hostings s
      join cloud_hostings h on h.id = s.hosting_id and h.user_id = s.user_id
      join cloud_hosting_revisions r on r.hosting_id = h.id and r.revision = h.revision
      left join cloud_harness_leases l on l.hosting_id = h.id and l.daemon = h.daemon
      left join cloud_harness_nodes n on n.daemon = l.daemon
      where s.user_id = ${userId}
        and s.revoked_at is null
        and ${grant ?? sql`false`}
        and ${inArray(sql`s.computer_id`, ids)}
      order by s.created_at, s.project_id, s.bot_id`)
    : []
  const byStudio = new Map<
    string,
    Array<{
      projectId: string
      botId: string
      computerAccess: 'isolated' | 'workspace' | 'desktop'
      ready: boolean
      paused?: boolean
      standby?: boolean
    }>
  >()
  for (const {
    computerId,
    projectId,
    botId,
    computerAccess,
    ready,
    paused,
    standby,
  } of studioRows) {
    const list = byStudio.get(computerId) ?? []
    list.push({
      projectId,
      botId,
      computerAccess,
      ready,
      ...(paused ? { paused: true } : {}),
      ...(standby ? { standby: true } : {}),
    })
    byStudio.set(computerId, list)
  }
  return {
    usage: { ...totals, maxTransfer },
    next,
    computers: workspaces.map(
      ({
        id,
        app,
        appGeneration,
        agentEnabled,
        appHeartbeat,
        envKeys,
        alias,
        challenge,
        verifiedUntil,
        active,
        history,
        failed,
        until,
        hostingId,
        seedRevision,
        ...workspace
      }) => {
        const row = hostingId ? byHosting.get(hostingId) : undefined
        const info = hostingId ? capacity.get(hostingId) : undefined
        return {
          id,
          workspace,
          runtime: runtimes.get(id) ?? null,
          appGeneration,
          agentEnabled,
          studioBots: byStudio.get(id) ?? [],
          app: app
            ? {
                ...app,
                envKeys,
                customDomain: alias ? { name: alias, challenge, verifiedUntil } : null,
                active,
                history,
                failed: failed === appGeneration,
                ready:
                  !!active &&
                  !!until &&
                  until.getTime() > Date.now() &&
                  !!appHeartbeat &&
                  Date.now() - appHeartbeat.getTime() < 30000,
              }
            : null,
          jobs: byWorkspace.get(workspace.workspaceId) ?? [],
          hosting:
            row && info
              ? {
                  host: row.host,
                  spec: {
                    cpu: row.host.cpu,
                    memoryMiB: row.host.memoryMiB,
                    diskMiB: row.host.diskMiB,
                    idleMinutes: row.host.idleMinutes,
                  },
                  lastActiveAt: row.host.lastActiveAt,
                  sleeping: row.host.sleeping,
                  seedRevision,
                  releaseId: row.release.releaseId,
                  eligible: info.eligible,
                  available: info.available,
                  checkpoint: info.checkpoint,
                  leaseExpiresAt: row.expires,
                  placement: placement(row.host.desired, row.live, info.eligible),
                }
              : null,
        }
      },
    ),
  }
}
