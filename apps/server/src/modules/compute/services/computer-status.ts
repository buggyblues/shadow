import { workstationFreshUntil } from './compute-fence'
import { sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import { standard } from '../../../lib/computer-runtime'
import { cloudGrants } from './cloud-grants'
import { accessCapacity, fits } from './compute-capacity'

type Budget = { slots: number; cpu: number; memoryMiB: number; diskMiB: number }
type AccessNode = {
  fingerprint: string
  expiresInSeconds: number
  routed: boolean
  admitted: boolean
  budget: Budget
  reserved: Budget
  fitsMinimum: boolean
}
export type ComputerSnapshot = {
  observedAt: string
  expiredNodes: number
  nodes: AccessNode[]
  machines: {
    total: number
    queued: number
    starting: number
    ready: number
    draining: number
    stopped: number
    sleeping: number
    recovering: number
    staleReady: number
    disconnected: number
    inaccessible: number
    leaseLost: number
    startFailed: number
    saveFailed: number
  }
  queue: { dispatchable: number; busy: number; blocked: number; oldestWaitSeconds: number | null }
  sync: { lastSyncAt: string | null; oldestReadySyncAt: string | null; readyNeverSynced: number }
}

// The control API defaults a new interactive machine to one core, with the
// standard memory and disk. Free capacity is distinct from gateway health.
export function assessComputers(snapshot: ComputerSnapshot) {
  const nodes = snapshot.nodes.map((node) => {
    const { budget, reserved } = node
    const healthy =
      node.expiresInSeconds > 0 &&
      node.routed &&
      node.admitted &&
      budget.slots > 0 &&
      budget.cpu >= 1 &&
      budget.memoryMiB >= standard.memoryMiB &&
      budget.diskMiB >= standard.diskMiB
    const overBudget =
      reserved.slots > budget.slots ||
      reserved.cpu > budget.cpu ||
      reserved.memoryMiB > budget.memoryMiB ||
      reserved.diskMiB > budget.diskMiB
    return { ...node, healthy, available: healthy && node.fitsMinimum && !overBudget, overBudget }
  })
  const healthyNodes = nodes.filter((n) => n.healthy).length
  const availableNodes = nodes.filter((n) => n.available).length
  const issues: string[] = []
  if (!healthyNodes) issues.push('no_healthy_node')
  // Placement runs on the gateway. A second healthy node does not prevent
  // that scheduler from choosing a daemon missing from this API's route map.
  if (nodes.some((n) => n.admitted && !n.routed)) issues.push('missing_route')
  if (nodes.some((n) => n.overBudget)) issues.push('over_budget')
  if (snapshot.queue.blocked) issues.push('placement_blocked')
  const m = snapshot.machines
  if (m.disconnected) issues.push('heartbeat_lost')
  if (m.inaccessible) issues.push('access_unavailable')
  if (m.recovering) issues.push('recovering')
  if (m.staleReady) issues.push('stale_ready')
  if (m.leaseLost) issues.push('lease_lost')
  if (m.startFailed) issues.push('start_failed')
  if (m.saveFailed) issues.push('save_failed')
  return { ...snapshot, nodes, healthyNodes, availableNodes, issues, ok: !issues.length }
}

// Use a single database snapshot and the scheduler's reservation ledger.
// Only the final allowlisted aggregates leave PostgreSQL. No ticket, actor,
// route URL, raw daemon name, workspace path or workload payload is selected.
export async function computerStatus(db: Pick<Database, 'execute'>) {
  const { access, canLaunch, routes } = cloudGrants()
  const allowed = JSON.stringify([...access].filter(canLaunch))
  const routed = JSON.stringify([...routes.keys()])
  const [snapshot] = await db.execute<ComputerSnapshot>(sql`
    with ${accessCapacity},
    policy as (
      select array(select jsonb_array_elements_text(${allowed}::jsonb)) as allowed,
             array(select jsonb_array_elements_text(${routed}::jsonb)) as routes
    ),
    nodes as (
      select n.*, n.daemon=any(p.routes) as routed,
             jsonb_typeof(n.users_allowed)='array' and n.users_allowed ?| p.allowed as admitted,
             ${fits} as fits_minimum
      from live n cross join policy p
      cross join (values(1,${standard.memoryMiB}::int,${standard.diskMiB}::int)) h(cpu,memory_mib,disk_mib)
    ),
    machines as (
      select w.phase,w.desired,w.issue,w.last_sync_at,w.next_check,w.expires_at,
             w.cpu,w.memory_mib,w.disk_mib,c.user_id::text as actor,
             c.user_id::text=any(p.allowed) as permitted,
             coalesce(w.expires_at>statement_timestamp(),false) as leased,
             w.token is not null and w.expires_at<=case when w.phase='ready' then ${workstationFreshUntil} else statement_timestamp() end as recovering,
             w.phase='ready' and w.desired='running' and w.epoch=w.generation
               and w.expires_at>${workstationFreshUntil} as ready,
             n.daemon is null as offline,
             n.routed and n.users_allowed @> jsonb_build_array(c.user_id::text) as reachable
      from cloud_workstations w join cloud_computers c on c.id=w.computer_id
      left join nodes n on n.daemon=w.daemon cross join policy p
      where c.destroyed_at is null and c.workspace_id is not null
    ),
    waiting as (
      select actor,permitted,cpu,memory_mib,disk_mib,count(*) as requests,
             min(greatest(next_check,expires_at)) as since
      from machines where desired='running' and not leased and next_check<=statement_timestamp()
      group by actor,permitted,cpu,memory_mib,disk_mib
    ),
    placement as (
      select h.requests,h.since,offer.* from waiting h cross join lateral (
        select coalesce(bool_or(n.slots>0 and h.cpu<=n.cpu and h.memory_mib<=n.memory_mib
          and h.disk_mib<=n.disk_mib),false) as eligible,
          coalesce(bool_or(${fits}),false) as available
        from nodes n where h.permitted and n.routed and n.users_allowed @> jsonb_build_array(h.actor)
      ) offer
    )
    select to_jsonb(statement_timestamp()) #>> '{}' as "observedAt",
      (select count(*)::int from cloud_access_nodes where expires_at<=statement_timestamp()) as "expiredNodes",
      (select coalesce(jsonb_agg(jsonb_build_object(
        'fingerprint',left(encode(sha256(convert_to(n.daemon,'UTF8')),'hex'),12),
        'expiresInSeconds',ceil(extract(epoch from n.expires_at-statement_timestamp())),
        'routed',n.routed,'admitted',n.admitted,'fitsMinimum',n.fits_minimum,
        'budget',jsonb_build_object('slots',n.slots,'cpu',n.cpu,'memoryMiB',n.memory_mib,'diskMiB',n.disk_mib),
        'reserved',jsonb_build_object('slots',n.used,'cpu',n.used_cpu,'memoryMiB',n.used_memory,'diskMiB',n.used_disk)
      ) order by n.daemon),'[]'::jsonb) from nodes n) as nodes,
      jsonb_build_object(
        'total',count(*),
        'queued',count(*) filter(where phase='starting' and not leased and not recovering),
        'starting',count(*) filter(where phase='starting' and leased),
        'ready',count(*) filter(where ready),
        'draining',count(*) filter(where phase='draining' and not recovering),
        'stopped',count(*) filter(where phase='stopped' and desired='stopped'),
        'sleeping',count(*) filter(where phase='stopped' and desired='sleeping'),
        'recovering',count(*) filter(where recovering),
        'staleReady',count(*) filter(where phase='ready' and leased and not ready),
        'disconnected',count(*) filter(where leased and offline),
        'inaccessible',count(*) filter(where leased and not offline and not (permitted and reachable)),
        'leaseLost',count(*) filter(where issue='lease_lost'),
        'startFailed',count(*) filter(where issue='start_failed'),
        'saveFailed',count(*) filter(where issue='save_failed')
      ) as machines,
      (select jsonb_build_object(
        'dispatchable',coalesce(sum(requests) filter(where available),0),
        'busy',coalesce(sum(requests) filter(where eligible and not available),0),
        'blocked',coalesce(sum(requests) filter(where not eligible),0),
        'oldestWaitSeconds',floor(extract(epoch from statement_timestamp()-min(since)))
      ) from placement) as queue,
      jsonb_build_object('lastSyncAt',max(last_sync_at),
        'oldestReadySyncAt',min(last_sync_at) filter(where ready),
        'readyNeverSynced',count(*) filter(where ready and last_sync_at is null)
      ) as sync
    from machines`)
  if (!snapshot) throw Error('Missing computer status')
  return assessComputers(snapshot)
}

export function formatComputerStatus(status: ReturnType<typeof assessComputers>) {
  const fields = (data: Record<string, unknown>) =>
    Object.entries(data)
      .map(([k, v]) => k + '=' + (v ?? '-'))
      .join(' ')
  const budget = (node: AccessNode, key: keyof Budget) =>
    node.reserved[key] + '/' + node.budget[key]
  return [
    'computer-status ' + (status.ok ? 'ok' : status.issues.join(',')) + ' ' + status.observedAt,
    'nodes ' +
      fields({
        healthy: status.healthyNodes,
        available: status.availableNodes,
        expired: status.expiredNodes,
      }),
    ...status.nodes.map(
      (n) =>
        'node ' +
        n.fingerprint +
        ' ' +
        fields({
          healthy: n.healthy,
          routed: n.routed,
          admitted: n.admitted,
          available: n.available,
          overBudget: n.overBudget,
          expiresInSeconds: n.expiresInSeconds,
          slots: budget(n, 'slots'),
          cpu: budget(n, 'cpu'),
          memoryMiB: budget(n, 'memoryMiB'),
          diskMiB: budget(n, 'diskMiB'),
        }),
    ),
    'machines ' + fields(status.machines),
    'queue ' + fields(status.queue),
    'sync ' + fields(status.sync),
  ].join('\n')
}
