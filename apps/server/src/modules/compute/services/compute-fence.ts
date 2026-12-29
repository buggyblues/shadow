import { type SQL, sql } from 'drizzle-orm'
import type { AccessGrant } from './computer-access.service'

// A lease fences writers for 24s. Give interactive clients a recovering
// state after four missed 1.5s heartbeats without shortening that fence.
const workstationLeaseSeconds = 24
const readinessSeconds = 6
export const workstationExpiry = sql`clock_timestamp()+make_interval(secs=>${workstationLeaseSeconds})`
export const workstationFreshUntil = sql`clock_timestamp()+make_interval(secs=>${workstationLeaseSeconds - readinessSeconds})`

// An UPDATE may evaluate its WHERE clause before waiting on another session's
// SELECT FOR UPDATE. If the holder didn't modify the row, PostgreSQL can resume
// without checking the time again. Read the locked row first, then check the
// database clock outside the materialized result, in the same transaction.
export function liveAfterLock(candidate: SQL) {
  return sql`exists (
    with claimed as materialized (${candidate})
    select 1 from claimed where expires_at>clock_timestamp()
  )`
}

export function ownsComputer(g: AccessGrant) {
  return sql`computer_id=${g.id} and token=${g.lease} and epoch=${g.generation}
    and ${liveAfterLock(sql`
      select w.expires_at from cloud_workstations w join cloud_computers c on c.id=w.computer_id
      where w.computer_id=${g.id} and w.token=${g.lease} and w.epoch=${g.generation}
        and c.user_id=${g.userId} and c.workspace_id=${g.workspaceId} and c.destroyed_at is null
      for update of w
    `)}`
}

type WorkerClaim = {
  hostingId: string
  token: string
  daemon?: string
  identity?: string
  userId?: string
}
export function ownsWorker({ hostingId, token, daemon, identity, userId }: WorkerClaim) {
  return liveAfterLock(sql`
    select l.expires_at from cloud_harness_leases l join cloud_hostings h on h.id=l.hosting_id
    where l.hosting_id=${hostingId} and l.token=${token} and h.daemon=l.daemon and h.desired<>'stopped'
      ${daemon === undefined ? sql`` : sql`and l.daemon=${daemon}`}
      ${identity === undefined ? sql`` : sql`and l.identity=${identity}`}
      ${userId === undefined ? sql`` : sql`and h.user_id=${userId}`}
    for update of l
  `)
}
