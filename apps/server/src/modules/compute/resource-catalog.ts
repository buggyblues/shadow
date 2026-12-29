import { sql, type SQL } from 'drizzle-orm'
import type { Database } from '../../db'
import { cloudGrants } from './services/cloud-grants'

export const resourceKinds = [
  'machine',
  'computer',
  'workspace',
  'runtime',
  'bot',
  'application',
  'job',
  'lease',
] as const
export type ResourceKind = (typeof resourceKinds)[number]

export interface Resource {
  key: string
  kind: ResourceKind
  source: string
  state: string
  name?: string
  computerKey?: string
  workspaceKey?: string
  machineKey?: string
  parentKey?: string
  projectId?: string
  generation?: number
  revision?: number
  expiresAt?: string
}

interface Query {
  kind?: ResourceKind
  cursor?: string
  limit: number
}

// Keys are display references, never authorizations. Projections select an
// explicit set of fields. In particular no host name, token, environment,
// job input, storage path, or project conversation is returned.
function rows(kind: ResourceKind, source: string, fields: SQL) {
  return sql`select ${kind}::text kind,${source}::text source, ${fields}`
}
function pairedComputers(userId: string) {
  return sql`
   select p.computer_id,p.project_key,p.label,
     case when p.heartbeat_at>extract(epoch from now())-60 and p.heartbeat_at<=extract(epoch from now())+60
       then 'online' else 'offline' end state
   from application_paired_computers_v1 p
   join studio_service_access_v1 a on a.project_key=p.project_key and a.actor_id=p.actor_id
   where p.actor_id=${userId}::text and a.role in ('owner','editor')`
}

function catalogRows(userId: string, paired: boolean) {
  const grant = cloudGrants().grants(userId)
  const parts: SQL[] = []
  const owner = sql`${userId}::uuid`
  if (paired) {
    parts.push(
      rows(
        'machine',
        'paired',
        sql`
     'machine:paired:'||p.computer_id as key,
     jsonb_build_object('state',p.state,'name',p.label,'projectId',p.project_key) details
     from paired p`,
      ),
    )
    parts.push(
      rows(
        'computer',
        'paired',
        sql`
     'computer:paired:'||p.computer_id as key,
     jsonb_build_object('state',p.state,'name',p.label,'projectId',p.project_key,
       'machineKey','machine:paired:'||p.computer_id) details from paired p`,
      ),
    )
  }
  if (grant.workspaces)
    parts.push(
      rows(
        'workspace',
        'snapshot',
        sql`
   'workspace:'||w.workspace_id as key,
   jsonb_build_object('state','available','name',w.name,'revision',w.revision) details
   from (select distinct on (workspace_id) workspace_id,name,revision from sandbox_snapshots
     where user_id=${owner} order by workspace_id,revision desc) w`,
      ),
    )
  if (grant.computers) {
    // The managed machine key names a user's placement, not a provider node.
    // It only exists during the assignment, and changes on a new epoch.
    const machine = sql`'machine:managed:'||c.id||':'||c.epoch`
    parts.push(
      rows(
        'machine',
        'managed',
        sql`${machine} as key,
     jsonb_build_object('state',case when c.expires_at>now() then 'assigned' else 'recovering' end,
       'computerKey','computer:'||c.id) details from computers c where c.epoch is not null and c.expires_at is not null`,
      ),
    )
    parts.push(
      rows(
        'computer',
        'managed',
        sql`'computer:'||c.id as key,
     jsonb_build_object('state',case when c.desired='sleeping' and c.phase='stopped' then 'sleeping'
       when c.expires_at<=now() and c.phase='ready' then 'recovering' else coalesce(c.phase,'stopped') end,
       'name',c.name,'workspaceKey','workspace:'||c.workspace_id,'generation',c.generation,
       'machineKey',case when c.expires_at is not null then ${machine} end) details from computers c`,
      ),
    )
    parts.push(
      rows(
        'runtime',
        'desktop',
        sql`'runtime:desktop:'||c.id as key,
     jsonb_build_object('state',case when c.expires_at<=now() then 'recovering' else c.phase end,
       'computerKey','computer:'||c.id,'workspaceKey','workspace:'||c.workspace_id,'generation',c.generation) details
     from computers c where c.phase is not null and c.phase<>'stopped'`,
      ),
    )
    parts.push(
      lease(
        'desktop',
        sql`c.id`,
        sql`'runtime:desktop:'||c.id`,
        sql`c.expires_at`,
        sql`computers c where c.phase<>'stopped' and c.expires_at is not null`,
      ),
    )
    parts.push(
      rows(
        'job',
        'sandbox',
        sql`'job:sandbox:'||j.id as key,
     jsonb_build_object('state',j.status,'workspaceKey','workspace:'||(j.workspace->>'workspaceId')) details
     from cloud_sandbox_jobs j where j.user_id=${owner}`,
      ),
    )
    parts.push(
      lease(
        'sandbox',
        sql`j.id`,
        sql`'job:sandbox:'||j.id`,
        sql`j.lease_until`,
        sql`cloud_sandbox_jobs j where j.user_id=${owner} and j.status='running' and j.lease_until is not null`,
      ),
    )
    parts.push(
      rows(
        'application',
        'service',
        sql`'application:service:'||a.id as key,
     jsonb_build_object('state',a.phase,'name',a.name,'generation',a.generation,'computerKey','computer:'||a.computer_id) details
     from cloud_computer_apps a where a.user_id=${owner}`,
      ),
    )
    parts.push(
      rows(
        'application',
        'desktop-publish',
        sql`'application:desktop:'||c.id as key,
     jsonb_build_object('state',case when c.app_until>now() and c.published then 'online' else 'offline' end,
       'generation',c.app_generation,'computerKey','computer:'||c.id) details from computers c where c.configured`,
      ),
    )
    parts.push(
      lease(
        'desktop-publish',
        sql`c.id`,
        sql`'application:desktop:'||c.id`,
        sql`c.app_until`,
        sql`computers c where c.configured and c.app_until is not null`,
      ),
    )
  }
  if (grant.harness) {
    parts.push(
      rows(
        'bot',
        'hosting',
        sql`'bot:hosting:'||h.id as key,
     jsonb_build_object('state',case when h.sleeping and h.phase='stopped' then 'sleeping'
       when h.phase='ready' and not coalesce(h.expires_at>now(),false) then 'recovering' else h.phase end,
       'computerKey','computer:'||h.computer_id,'name',h.name,'generation',h.generation,'revision',h.revision) details from bots h`,
      ),
    )
    parts.push(
      rows(
        'runtime',
        'hosting',
        sql`'runtime:hosting:'||h.id as key,
     jsonb_build_object('state',case when h.expires_at<=now() then 'recovering' else h.phase end,
       'parentKey','bot:hosting:'||h.id,'generation',h.generation) details from bots h where h.phase<>'stopped'`,
      ),
    )
    parts.push(
      lease(
        'hosting',
        sql`h.id`,
        sql`'runtime:hosting:'||h.id`,
        sql`h.expires_at`,
        sql`bots h where h.expires_at is not null`,
      ),
    )
    if (grant.computers)
      parts.push(
        rows(
          'job',
          'agent',
          sql`'job:agent:'||t.id as key,
     jsonb_build_object('state',t.status,'computerKey','computer:'||t.computer_id) details
     from cloud_agent_turns t where t.user_id=${owner}`,
        ),
      )
  }
  parts.push(
    rows(
      'bot',
      'messaging',
      sql`'bot:messaging:'||a.id as key,
    jsonb_build_object('state',a.status,'name',coalesce(u.display_name,u.username)) details
    from agents a join users u on u.id=a.user_id where a.owner_id=${owner}`,
    ),
  )
  parts.push(
    rows(
      'application',
      'publication',
      sql`'application:publication:'||a.id as key,
    jsonb_build_object('state',a.visibility,'name',a.title) details
    from hosted_app_publications_v1 a where a.owner_id=${owner} and a.revoked_at is null`,
    ),
  )
  return sql`
   with paired as (${paired ? pairedComputers(userId) : sql`select null where false`}),
   computers as (
     select c.id,c.workspace_id,c.app is not null configured,c.app_active is not null published,
       c.app_until,c.app_generation,w.phase,w.desired,w.generation,w.epoch,w.expires_at,
       (select name from sandbox_snapshots s where s.user_id=c.user_id and s.workspace_id=c.workspace_id order by revision desc limit 1) as name
     from cloud_computers c left join cloud_workstations w on w.computer_id=c.id
     where c.user_id=${owner} and c.destroyed_at is null and c.workspace_id is not null
   ),bots as (
     select h.id,h.name,h.phase,h.sleeping,h.generation,h.revision,l.expires_at,
       case when ${grant.computers} then coalesce(s.computer_id,c.id) end computer_id
     from cloud_hostings h left join cloud_harness_leases l on l.hosting_id=h.id
     left join cloud_computers c on c.hosting_id=h.id and c.user_id=h.user_id and c.destroyed_at is null
     left join cloud_studio_hostings s on s.hosting_id=h.id and s.user_id=h.user_id and s.revoked_at is null
     where h.user_id=${owner}
   ),inventory as (${sql.join(parts, sql` union all `)})`
}
function lease(source: string, id: SQL, parent: SQL, expires: SQL, from: SQL) {
  return rows(
    'lease',
    source,
    sql`${'lease:' + source + ':'}::text||${id} as key,
   jsonb_build_object('state',case when ${expires}>now() then 'active' else 'expired' end,
     'parentKey',${parent},'expiresAt',${expires}) details from ${from}`,
  )
}

export async function listResources(db: Pick<Database, 'execute'>, userId: string, query: Query) {
  const [views] = await db.execute<{ paired: boolean }>(sql`select
   to_regclass(format('%I.application_paired_computers_v1',current_schema())) is not null and
   to_regclass(format('%I.studio_service_access_v1',current_schema())) is not null as paired`)
  const catalog = catalogRows(userId, Boolean(views?.paired))
  const result = await db.execute<{
    key: string
    kind: ResourceKind
    source: string
    details: Omit<Resource, 'key' | 'kind' | 'source'>
  }>(sql`
    ${catalog} select key,kind,source,jsonb_strip_nulls(details) as details from inventory
    where key>${query.cursor ?? ''} ${query.kind ? sql`and kind=${query.kind}` : sql``}
    order by key limit ${query.limit + 1}`)
  const items = result
    .slice(0, query.limit)
    .map(({ key, kind, source, details }) => ({ key, kind, source, ...details }))
  return {
    items,
    nextCursor: result.length > query.limit ? (items.at(-1)?.key ?? null) : null,
    pairedAvailable: Boolean(views?.paired),
  }
}
