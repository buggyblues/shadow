import { createHash, createHmac, randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { Database } from '../../../db'
import { hostings, harnessLeases as leases, harnessNodes as nodes } from '../../../db/schema'
import { standard } from '../../../lib/computer-runtime'
import { agentHarness, agentReleaseSql, type HarnessRelease } from '../../../lib/harness-contract'
import { docker, type HarnessDocker, workerNetwork } from '../../../lib/harness-docker'
import {
  runtimeCredential,
  signingKeyReady,
  studioReleases,
  validModelProxy,
} from '../../../lib/project-agent'
import {
  type Binding,
  matchBinding,
  nodeBindings,
  volumeIdentity,
} from '../../../lib/workload-binding'
import { workspaceBucket } from '../../../lib/workspace-objects'
import { activeComputeOwner, lockComputeOwner } from '../../../security/compute-account'
import { cloudGrants } from '../../compute/services/cloud-grants'
import {
  fits,
  liveNodes,
  matchesIdentity,
  parseComputeHost,
  placementLock,
  pressure,
} from '../../compute/services/compute-capacity'
import { liveAfterLock, ownsWorker } from '../../compute/services/compute-fence'
import { computerSeeds } from '../../compute/services/computer-control.service'

export const offerKey = (b: Pick<Binding, 'hostingId' | 'userId' | 'releaseId' | 'imageId'>) =>
  [b.hostingId, b.userId, b.releaseId, b.imageId].join(':')
export const leaseExpiry = sql`clock_timestamp()+interval '30 seconds'`
type StudioOffer = typeof nodes.$inferSelect.studio
export async function advertise(
  db: Database,
  daemon: string,
  slots: number,
  offers: Record<string, string>,
  { cpu, memoryMiB, diskMiB } = { cpu: 2 * slots, memoryMiB: 1536 * slots, diskMiB: 512 * slots },
  studio: StudioOffer = null,
) {
  const capacity = { cpu, memoryMiB, diskMiB, studio }
  const expiresAt = sql`clock_timestamp()+interval '30 seconds'`
  await db
    .insert(nodes)
    .values({ daemon, slots, offers, expiresAt, ...capacity })
    .onConflictDoUpdate({ target: nodes.daemon, set: { slots, offers, expiresAt, ...capacity } })
}

// An idle node must be discoverable before the first Studio binding exists.
// The origin, network and proxy credentials never leave this supervisor.
function studioUsersOnNode(users: ReadonlySet<string>) {
  const origin = process.env.SHADOW_AGENT_ORIGIN
  const modelBaseUrl = process.env.SHADOW_AGENT_MODEL_BASE_URL
  if (
    !origin ||
    !URL.canParse(origin) ||
    !origin.startsWith('https://') ||
    new URL(origin).origin !== origin ||
    !signingKeyReady() ||
    !validModelProxy(modelBaseUrl)
  )
    return null
  const grants = cloudGrants()
  const allowed = [...users].filter((id) => grants.hosting.has(id) && grants.canRunCode(id))
  return allowed.length ? allowed : null
}

// Stop trusting the credential as soon as Studio withdraws the registration
// or the granting member's write access. Keep the old intent and checkpoint
// history, but free the computer only after the previous lease is fenced.
// A missing Studio installation is not evidence of revocation.
export async function reconcileStudioGrants(db: Database) {
  const [platform] = await db.execute<{ available: boolean }>(sql`
    select to_regclass(format('%I.studio_service_access_v1',current_schema())) is not null
       and to_regclass(format('%I.application_subjects_v1',current_schema())) is not null
       and (
         to_regclass(format('%I.cloud_native_requests',current_schema())) is not null
         or exists(select 1 from cloud_studio_hostings where revoked_at is null)
         or exists(select 1 from cloud_studio_hostings s
           join cloud_computers c on c.hosting_id=s.hosting_id)
       ) as available`)
  if (!platform?.available) return
  await db.transaction(async (tx) => {
    const [gate] = await tx.execute<{ locked: boolean }>(sql`
     select pg_try_advisory_xact_lock(hashtextextended('studio-hosting-grants',0)) as locked`)
    if (!gate?.locked) return
    await tx.execute(sql`
      with invalid as (
        select s.hosting_id from cloud_studio_hostings s
        join cloud_hostings h on h.id=s.hosting_id
        where s.revoked_at is null and not exists (
          select 1 from studio_service_access_v1 p
          join application_subjects_v1 a on a.resource_id=p.project_key and a.subject_id=s.bot_id
          where p.project_key=s.project_id and p.actor_id=s.user_id::text
          and p.role in ('owner','editor') and a.actor_id=s.user_id::text
        ) order by s.hosting_id limit 128 for update of h,s skip locked
      ), revoked as (
        update cloud_studio_hostings s set revoked_at=clock_timestamp()
        from invalid i where s.hosting_id=i.hosting_id returning s.hosting_id
      )
      update cloud_hostings h set desired='stopped',generation=generation+1,
        next_check=clock_timestamp(),sleeping=false,
        phase=case when daemon is null then 'stopped' else 'draining' end
      from revoked r where h.id=r.hosting_id`)
    // A revoked or paused connection fences inference in the same database
    // snapshot. Stop reserving compute too. Keep the Bot, history and pins
    // readable. Resuming a grant never restarts a workload on its own.
    const [model] = await tx.execute<{ installed: boolean }>(sql`
      select to_regclass(format('%I.application_native_access_v1',current_schema())) is not null
          and to_regprocedure(format('%I.native_authorized_v1(uuid)',current_schema())) is not null as installed`)
    if (model?.installed) {
      // A reservation older than the dispatch window cannot subsequently start.
      // Once dispatched, keep the hold and block implicit redelivery until a
      // real receipt is reconciled. The longest permitted inference is 240s.
      await tx.execute(sql`
      with stale as materialized (
        select request_id from cloud_native_requests
        where outcome='pending' and started<=statement_timestamp()-interval '30 seconds'
          and (dispatched_at is null or started<=statement_timestamp()-interval '5 minutes')
        order by started limit 256 for update skip locked
      )
      update cloud_native_requests r set finished=clock_timestamp(),
        outcome=case when r.dispatched_at is null then 'rejected' else 'unknown' end
      from stale where r.request_id=stale.request_id and r.outcome='pending'`)
      await tx.execute(sql`
      with blocked as (
        select h.id from cloud_studio_hostings s join cloud_hostings h on h.id=s.hosting_id
        where s.revoked_at is null and (h.desired='running' or h.sleeping) and not native_authorized_v1(h.id)
        order by h.id limit 128 for update of h,s skip locked
      )
      update cloud_hostings h set desired='stopped',generation=generation+1,
        next_check=clock_timestamp(),sleeping=false,
        phase=case when daemon is null then 'stopped' else 'draining' end
      from blocked where h.id=blocked.id`)
      const [turns] = await tx.execute<{ ready: boolean }>(sql`
      select to_regclass(format('%I.application_native_queue_v1',current_schema())) is not null
        and to_regprocedure(format('%I.application_native_interrupt_v1(text,text,text)',current_schema())) is not null
      as ready`)
      if (turns?.ready)
        await tx.execute(sql`
      select application_native_interrupt_v1(s.project_id,s.bot_id,s.user_id::text)
      from application_native_queue_v1 q
      join cloud_studio_hostings s on s.project_id=q.resource_id and s.bot_id=q.subject_id
      where s.revoked_at is not null or not native_authorized_v1(s.hosting_id)
      order by s.hosting_id limit 128 for update of s skip locked`)
    }
    await tx.execute(sql`
      with idle as (
        select c.id from cloud_studio_hostings s
        join cloud_computers c on c.id=s.computer_id and c.hosting_id=s.hosting_id and c.user_id=s.user_id
        join cloud_hostings h on h.id=s.hosting_id and h.user_id=s.user_id
        where s.revoked_at is not null and h.desired='stopped' and h.phase='stopped'
          and h.daemon is null and not exists(select 1 from cloud_harness_leases l where l.hosting_id=h.id)
        order by c.id limit 128 for update of c,h skip locked
      )
      update cloud_computers c set hosting_id=null,seed_revision=null
      from idle where c.id=idle.id`)
  })
}

export async function announce(
  db: Database,
  runtime: Pick<HarnessDocker, 'daemon' | 'preflight'>,
  slots: number,
  catalog: Map<string, HarnessRelease>,
  users: ReadonlySet<string>,
) {
  try {
    await reconcileStudioGrants(db)
    await announceNode(db, runtime, slots, catalog, users)
  } catch (error) {
    // A locally detected fault withdraws Studio immediately. A lost database
    // connection is still bounded by the existing node expiration.
    await db
      .update(nodes)
      .set({ studio: null })
      .where(eq(nodes.daemon, runtime.daemon))
      .catch(() => {})
    throw error
  }
}

// A signed model gateway needs the Studio projections and an active
// tariff, including before the first Bot is created. Missing prerequisites
// must not appear as a usable driver in the creation wizard.
export async function nativeMeterReady(db: Pick<Database, 'execute'>, model?: string) {
  const [row] = await db.execute<{ ready: boolean }>(sql`
    select to_regclass(format('%I.application_model_claims_v1',current_schema())) is not null
      and to_regclass(format('%I.application_subjects_v1',current_schema())) is not null
      and to_regclass(format('%I.studio_service_access_v1',current_schema())) is not null
      and to_regclass(format('%I.application_native_access_v1',current_schema())) is not null
      and to_regclass(format('%I.application_native_material_v1',current_schema())) is not null
      and to_regprocedure(format('%I.native_connection_v1(text,text,text,text,integer,text)',current_schema())) is not null
      and exists(select 1 from cloud_native_prices p where p.active ${model === undefined ? sql`` : sql`and p.model=${model}`}) as ready`)
  return row?.ready === true
}

async function announceNode(
  db: Database,
  runtime: Pick<HarnessDocker, 'daemon' | 'preflight'>,
  slots: number,
  catalog: Map<string, HarnessRelease>,
  users: ReadonlySet<string>,
) {
  const offers: Record<string, string> = {}
  const loaded = await nodeBindings(db).catch(() => null)
  const bindings = loaded ?? []
  const matchesSeed = await computerSeeds(
    db,
    bindings.map((b) => b.hostingId),
  )
  const images = new Map<string, boolean>()
  const networks = new Map<string, boolean>()
  async function available(
    release: HarnessRelease,
    binding: Pick<Binding, 'network' | 'studio' | 'modelBaseUrl'>,
  ) {
    const imageKey = [
      release.imageId,
      release.harnessId,
      release.harnessVersion,
      release.sdkVersion,
    ].join(':')
    if (!images.has(imageKey))
      images.set(
        imageKey,
        await runtime.preflight(release).then(
          () => true,
          () => false,
        ),
      )
    if (!images.get(imageKey)) return false
    const key =
      (binding.studio || binding.modelBaseUrl ? 'internal:' : 'private:') + binding.network
    if (!networks.has(key))
      networks.set(
        key,
        await workerNetwork(binding).then(
          () => true,
          () => false,
        ),
      )
    return networks.get(key)
  }
  const storage = workspaceBucket()
  const host = parseComputeHost(await docker('info', '--format', '{{.ID}} {{.NCPU}} {{.MemTotal}}'))
  if (host.daemon !== runtime.daemon) throw Error('Harness daemon changed')
  const network = process.env.SHADOW_AGENT_NETWORK
  let studio: StudioOffer = null
  if (
    loaded &&
    storage &&
    network &&
    host.memoryMiB >= standard.memoryMiB &&
    host.diskMiB >= standard.diskMiB
  ) {
    try {
      const allowed = studioUsersOnNode(users)
      if (allowed && (await nativeMeterReady(db))) {
        const drivers: HarnessRelease[] = []
        const rollouts: HarnessRelease[] = []
        for (const { release, selectable } of studioReleases(catalog)) {
          const provider = agentHarness(release)!.id
          if (!selectable && !drivers.some((r) => agentHarness(r)?.id === provider)) continue
          if (await available(release, { studio: true, network })) {
            if (selectable) drivers.push(release)
            else rollouts.push(release)
          }
        }
        const [release, ...other] = drivers
        if (release) {
          studio = {
            users: allowed,
            release,
            ...(other.length + rollouts.length ? { rollouts: [...other, ...rollouts] } : {}),
            ...(other.length ? { drivers: other.map((r) => r.releaseId) } : {}),
          }
        }
      }
    } catch {
      // A malformed grant or profile must also withdraw the previous offer.
    }
  }
  const studioUsers = new Set(studio?.users)
  for (const b of bindings) {
    const release = catalog.get(b.releaseId)
    if (!matchesSeed(b) || !release || !users.has(b.userId) || !storage) continue
    if (
      b.studio &&
      (!studio ||
        !studioUsers.has(b.userId) ||
        (b.releaseId !== studio.release.releaseId &&
          !studio.rollouts?.some((r) => r.releaseId === b.releaseId)) ||
        b.network !== network)
    )
      continue
    try {
      matchBinding(bindings, b.hostingId, b.userId, release)
      if (await available(release, b)) offers[offerKey(b)] = volumeIdentity(b)
    } catch {
      /* Never advertise ambiguous bindings. */
    }
  }
  await advertise(db, runtime.daemon, slots, offers, host, studio)
}

// Both automatic placement and operator-fenced recovery must bind the same
// account and immutable image. The grant binds the model on the Bot.
const studioEligible = sql`s.revoked_at is null and s.user_id=h.user_id and n.slots>0
  and n.cpu>=h.cpu and n.memory_mib>=h.memory_mib and n.disk_mib>=h.disk_mib
  and n.studio->'users' @> jsonb_build_array(h.user_id::text)
  and (n.studio->'release'=r.release or n.studio->'rollouts' @> jsonb_build_array(r.release))`
export const studioPlacement = sql`(s.hosting_id is null or
  (n.expires_at>clock_timestamp() and ${studioEligible}))`

export function workerCredential(hostingId: string, computerId: string | null) {
  const token = randomUUID()
  const studioCredentialHash = computerId
    ? createHash('sha256')
        .update(runtimeCredential(token, computerId, hostingId))
        .digest('hex')
    : null
  return { token, studioCredentialHash }
}

// The digest also distinguishes an old Studio lease from an ordinary one:
// deleting the Studio registration must never downgrade its authorization.
// A wait on either row can outlive the other deadline. Lock both rows before
// comparing the earlier expiry against the database clock.
const studioRenewal = sql`case when ${leases.studioCredentialHash} is null then
  not exists(select 1 from cloud_studio_hostings s where s.hosting_id=${leases.hostingId})
  else ${liveAfterLock(sql`
    select least(n.expires_at,l.expires_at) as expires_at from cloud_studio_hostings s
    join cloud_harness_leases l on l.hosting_id=s.hosting_id
    join cloud_hostings h on h.id=s.hosting_id
    join cloud_hosting_revisions r on r.hosting_id=h.id and r.revision=h.revision
    join cloud_harness_nodes n on n.daemon=l.daemon
    where l.hosting_id=${leases.hostingId} and l.token=${leases.token} and ${studioEligible}
      and n.offers->>(h.id::text||':'||h.user_id::text||':'||(r.release->>'releaseId')||':'||(r.release->>'imageId'))=l.identity
    for update of l for share of n,s
  `)} end`

// Serialize only placement decisions. Docker starts, heartbeats and storage
// transfers are outside this lock. Node capacity counts unexpired leases.
// The cloud project service owns the queue. The scheduler reads subject IDs and
// the oldest pending sequence through the projection, never message content.
const queueContract = sql`select
  to_regclass(format('%I.application_native_queue_v1',current_schema())) is not null
  and to_regprocedure(format('%I.native_authorized_v1(uuid)',current_schema())) is not null
  as ready`

// When a node has an admissible waiting turn but no free slot, drain one
// idle Studio worker. Accepting a concurrent claim remains safe: drain waits
// for the actual worker's acknowledgement and commits its checkpoint. A turn
// arriving during drain wakes the same binding after its lease is released.
async function yieldIdleWorker(tx: Pick<Database, 'execute'>, daemon: string) {
  const rows = await tx.execute(sql`
    with ${liveNodes},
    waiting as materialized (
      select h.id,q.waiting,h.user_id
      from application_native_queue_v1 q
      join cloud_studio_hostings s on s.project_id=q.resource_id and s.bot_id=q.subject_id
      join cloud_hostings h on h.id=s.hosting_id and h.user_id=s.user_id
      join cloud_hosting_revisions r on r.hosting_id=h.id and r.revision=h.revision
      join live n on n.daemon=${daemon}
      left join cloud_harness_leases l on l.hosting_id=h.id
      cross join lateral (select h.id::text||':'||h.user_id::text||':'||(r.release->>'releaseId')||':'||(r.release->>'imageId') as key) k
      where q.waiting is not null and ${activeComputeOwner(sql`h.user_id`)} and s.revoked_at is null and h.daemon is null and l.hosting_id is null
        and (h.desired='running' or (h.sleeping and h.desired='stopped' and h.phase='stopped'))
        and ${studioEligible} and ${matchesIdentity} and not ${fits}
        and native_authorized_v1(h.id)
      order by q.waiting limit 1
    ), victim as (
      select h.id from waiting w
      join cloud_hostings h on h.daemon=${daemon}
      join cloud_studio_hostings s on s.hosting_id=h.id and s.revoked_at is null
      join cloud_harness_leases l on l.hosting_id=h.id and l.daemon=h.daemon
      where h.desired='running' and h.phase='ready' and not h.sleeping
        and h.heartbeat_at>clock_timestamp()-interval '15 seconds'
        and l.expires_at>clock_timestamp() and l.studio_credential_hash is not null
        and not exists(select from application_native_queue_v1 q
                       where q.resource_id=s.project_id and q.subject_id=s.bot_id)
        and not exists(select from cloud_hostings other
                       where other.daemon=h.daemon and other.desired='draining')
      order by (h.user_id=w.user_id) desc,h.last_active_at nulls last,h.id
      limit 1 for update of h skip locked
    )
    update cloud_hostings h set desired='draining',phase='draining',sleeping=true,
      heartbeat_at=null,generation=generation+1,next_check=clock_timestamp()
    from victim v where h.id=v.id returning h.id`)
  return rows.length > 0
}

export async function placeWorker(db: Database, runtime: Pick<HarnessDocker, 'daemon'>) {
  const daemon = runtime.daemon
  return db.transaction(async (tx) => {
    await tx.execute(placementLock)
    // A stopped or draining orphan cannot claim a new turn after expiry.
    await tx.execute(sql`with finished as (
   select h.id from cloud_hostings h join cloud_harness_leases l on h.id=l.hosting_id
   where h.desired<>'running' and l.expires_at<=clock_timestamp() for update of h,l skip locked
 ), removed as (
   delete from cloud_harness_leases l using finished f where l.hosting_id=f.id returning l.hosting_id
 ) update cloud_hostings h set daemon=null,phase='stopped',desired='stopped',heartbeat_at=null,observed_revision=null,observed_generation=h.generation
 from removed r where h.id=r.hosting_id`)
    // Unleased, already pinned containers belong to an older supervisor.
    // Never transfer those merely because their heartbeats stopped.
    const [queue] = await tx.execute<{ ready: boolean }>(queueContract)
    const demand = queue?.ready
      ? sql`left join application_native_queue_v1 q on q.resource_id=s.project_id and q.subject_id=s.bot_id`
      : sql`cross join (select null::bigint as waiting) q`
    const authorized = queue?.ready
      ? sql`(s.hosting_id is null or native_authorized_v1(h.id))`
      : sql`true`
    const [candidate] = await tx.execute<{
      id: string
      identity: string
      userId: string
      computerId: string | null
    }>(sql`
 with ${liveNodes}
 select h.id,h.user_id as "userId",picked.identity,s.computer_id as "computerId" from cloud_hostings h
 join cloud_hosting_revisions r on r.hosting_id=h.id and r.revision=h.revision
 left join cloud_harness_leases l on l.hosting_id=h.id
 left join cloud_studio_hostings s on s.hosting_id=h.id
 ${demand}
 cross join lateral (select h.id::text||':'||h.user_id::text||':'||(r.release->>'releaseId')||':'||(r.release->>'imageId') as key) k
 cross join lateral (
  select n.daemon,n.offers->>k.key as identity from live n
  where ${fits} and (n.offers->>k.key) is not null
  and ${studioPlacement} and (l.studio_credential_hash is null or s.hosting_id is not null)
  and (l.hosting_id is not null or h.daemon is null)
  and ${matchesIdentity}
  order by (n.daemon=l.daemon) asc,${pressure},n.daemon limit 1
 ) picked
 where (h.desired='running' or
        (h.sleeping and h.desired='stopped' and h.phase='stopped'
         and h.daemon is null and l.hosting_id is null and q.waiting is not null))
 and ${activeComputeOwner(sql`h.user_id`)} and ${agentReleaseSql(sql`r.release`)} and ${authorized}
 and picked.daemon=${daemon} and (l.hosting_id is null or l.expires_at<=clock_timestamp())
 order by (q.waiting is null),
   (select count(*) from cloud_harness_leases busy join cloud_hostings active on active.id=busy.hosting_id
     where active.user_id=h.user_id and busy.expires_at>statement_timestamp()),
   q.waiting,h.next_check,h.id limit 1 for update of h skip locked`)
    if (!candidate) return queue?.ready ? yieldIdleWorker(tx, daemon) : false
    if (!(await lockComputeOwner(tx, candidate.userId))) return false
    const assignment = {
      daemon,
      identity: candidate.identity,
      workspaceRevision: null,
      runtimeOwner: null,
      ...workerCredential(candidate.id, candidate.computerId),
      expiresAt: leaseExpiry,
    }
    const inserted = await tx
      .insert(leases)
      .values({ ...assignment, hostingId: candidate.id })
      .onConflictDoUpdate({
        target: leases.hostingId,
        set: assignment,
        setWhere: sql`${leases.expiresAt}<=clock_timestamp()`,
      })
      .returning({ id: leases.hostingId })
    if (!inserted.length) return false
    await tx
      .update(hostings)
      .set({
        daemon,
        generation: sql`case when sleeping then generation+1 else generation end`,
        desired: 'running',
        sleeping: false,
        phase: 'starting',
        nextCheck: sql`clock_timestamp()`,
        heartbeatAt: null,
        observedGeneration: null,
        observedRevision: null,
        failures: 0,
      })
      .where(eq(hostings.id, candidate.id))
    return true
  })
}

export async function renewLease(db: Database, daemon: string, hostingId: string, token: string) {
  const rows = await db
    .update(leases)
    .set({ expiresAt: leaseExpiry })
    .where(
      and(
        eq(leases.hostingId, hostingId),
        eq(leases.daemon, daemon),
        eq(leases.token, token),
        ownsWorker({ hostingId, token, daemon }),
        studioRenewal,
      ),
    )
    .returning({ id: leases.hostingId })
  return rows.length === 1
}

export async function grantWorker(cid: string, token: string, renew: () => Promise<boolean>) {
  const nonce = await docker(
    'exec',
    cid,
    'node',
    '-e',
    "fetch('http://127.0.0.1:3101/lease').then(r=>r.text()).then(console.log)",
  )
  if (!z.string().uuid().safeParse(nonce).success) throw Error('Invalid worker challenge')
  if (!(await renew())) return false
  const signature = createHmac('sha256', token).update(nonce).digest('hex')
  await docker(
    'exec',
    cid,
    'node',
    '-e',
    `fetch('http://127.0.0.1:3101/lease/${signature}',{method:'POST'}).then(r=>{if(!r.ok)process.exit(1)})`,
  )
  return true
}

export async function pulseWorkers(db: Database, runtime: Pick<HarnessDocker, 'daemon'>) {
  // A Docker daemon can serve multiple independent databases. Never touch
  // containers unless the database and the immutable labels agree.
  const assigned = await db
    .select({ id: leases.hostingId, token: leases.token })
    .from(leases)
    .where(and(eq(leases.daemon, runtime.daemon), sql`${leases.expiresAt}>clock_timestamp()`))
  if (!assigned.length) return
  const owned = new Map(assigned.map((row) => [row.id, row.token]))
  const rows = await docker(
    'ps',
    '--no-trunc',
    '--filter',
    'label=shadow.lease',
    '--format',
    '{{.ID}} {{.Label "shadow.hosting"}} {{.Label "shadow.lease"}}',
  )
  await Promise.all(
    rows
      .split('\n')
      .filter(Boolean)
      .map(async (row) => {
        const [cid, id, token] = row.split(' ')
        if (!cid || !id || !token || owned.get(id) !== token) return
        try {
          await grantWorker(cid, token, () => renewLease(db, runtime.daemon, id, token))
        } catch {
          /* A missing grant makes the local watchdog expire. */
        }
      }),
  )
}
