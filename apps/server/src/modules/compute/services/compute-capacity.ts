import { sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import { hostCapacity } from '../../../lib/computer-runtime'

export interface ComputeHost {
  daemon: string
  cpu: number
  memoryMiB: number
  diskMiB: number
}
export function parseComputeHost(line: string, env?: NodeJS.ProcessEnv): ComputeHost {
  const [daemon, cores, bytes, extra] = line.trim().split(/\s+/)
  const cpu = Number(cores),
    memoryMiB = Math.floor(Number(bytes) / 1048576)
  if (
    !daemon ||
    extra ||
    !Number.isSafeInteger(cpu) ||
    cpu <= 0 ||
    !Number.isSafeInteger(memoryMiB) ||
    memoryMiB <= 0
  )
    throw Error('Invalid Docker capacity')
  return { daemon, ...hostCapacity(cpu, memoryMiB, env) }
}

export const containerSpecs = {
  sandbox: { cpu: 1, memoryMiB: 448, diskMiB: 272 },
  application: { cpu: 1, memoryMiB: 1024, diskMiB: 448 },
} as const

// Preserve the existing placement lock across rolling supervisor upgrades.
export const placementLock = sql`select pg_advisory_xact_lock(hashtextextended('shadow:harness:placement',0))`

// The same reservation accounting is used by placement, manual recovery and the UI.
// Specifications cannot change while a lease exists.
export const reservations = sql`reserved as (
 select a.daemon,'worker' as kind,w.cpu,w.memory_mib,w.disk_mib
 from cloud_harness_leases a join cloud_hostings w on w.id=a.hosting_id
 where a.expires_at>statement_timestamp()
 union all
 select daemon,'computer',cpu,memory_mib,disk_mib from cloud_workstations
 where expires_at>statement_timestamp()
 union all
 select daemon,kind,cpu,memory_mib,disk_mib from cloud_compute_allocations
 where expires_at>statement_timestamp()
)`
export const nodeLoad = (kind: 'worker' | 'computer') => sql`cross join lateral (
 select count(*) filter(where kind=${kind}) as used,coalesce(sum(cpu),0) as used_cpu,
 coalesce(sum(memory_mib),0) as used_memory,coalesce(sum(disk_mib),0) as used_disk
 from reserved a where a.daemon=n.daemon
 ) load where n.expires_at>statement_timestamp()`
export const liveNodes = sql`${reservations}, live as (
 select n.*,load.* from cloud_harness_nodes n ${nodeLoad('worker')}
)`
export const accessCapacity = sql`${reservations}, live as (
 select n.*,load.* from cloud_access_nodes n ${nodeLoad('computer')}
)`
export const fits = sql`(n.used<n.slots and n.used_cpu+h.cpu<=n.cpu and n.used_memory+h.memory_mib<=n.memory_mib and n.used_disk+h.disk_mib<=n.disk_mib)`
export const pressure = sql`greatest((n.used+1)::float/n.slots,(n.used_cpu+h.cpu)::float/nullif(n.cpu,0),
 (n.used_memory+h.memory_mib)::float/nullif(n.memory_mib,0),(n.used_disk+h.disk_mib)::float/nullif(n.disk_mib,0))`

// Sleep releases the lease. Never start a fresh scope on wake if the
// most recent committed runtime identity is unavailable on this node.
export const matchesIdentity = sql`n.offers->>k.key = coalesce(l.identity,
 case when h.disk_mib>0 then (select p.identity from cloud_harness_checkpoints p
 where p.hosting_id=h.id and p.user_id=h.user_id order by p.created_at desc,p.revision desc limit 1) end,
 n.offers->>k.key)`

type Store = Pick<Database, 'execute'>
type ContainerClaim = {
  kind: keyof typeof containerSpecs
  token: string
  id: string
  generation: number
  seconds: number
}

// Call inside a transaction with placementLock. There is no Docker I/O under the lock.
// A renewing allocation doesn't require free space for a second copy of itself.
export async function reserveContainer(tx: Store, host: ComputeHost, claim: ContainerClaim) {
  const { token, id, kind, generation, seconds } = claim
  const { cpu, memoryMiB, diskMiB } = containerSpecs[kind]
  const [ok] = await tx.execute(sql`
 with ${reservations}, remaining as (
   select coalesce(sum(cpu),0) as cpu,coalesce(sum(memory_mib),0) as mem,coalesce(sum(disk_mib),0) as disk
   from reserved where daemon=${host.daemon}
 )
 insert into cloud_compute_allocations(token,resource_id,generation,daemon,kind,cpu,memory_mib,disk_mib,expires_at)
 select ${token},${id},${generation},${host.daemon},${kind},${cpu},${memoryMiB},${diskMiB},
   clock_timestamp()+make_interval(secs=>${seconds}) from remaining
 where (cpu<=${host.cpu - cpu} and mem<=${host.memoryMiB - memoryMiB} and disk<=${host.diskMiB - diskMiB})
 or exists(select 1 from cloud_compute_allocations where token=${token} and resource_id=${id}
 and generation=${generation} and daemon=${host.daemon} and kind=${kind} and expires_at>statement_timestamp())
 on conflict(token,resource_id,generation) do update set expires_at=excluded.expires_at
 where cloud_compute_allocations.daemon=excluded.daemon and cloud_compute_allocations.kind=excluded.kind
 returning token`)
  return !!ok
}

export async function releaseContainer(db: Store, token: string, id: string, generation: number) {
  await db.execute(
    sql`delete from cloud_compute_allocations where token=${token} and resource_id=${id} and generation=${generation}`,
  )
}
