import { and, eq, isNotNull, isNull, lte, ne, or, sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import {
  hostings as hosts,
  harnessLeases as leases,
  hostingRevisions as versions,
} from '../../../db/schema'
import {
  agentHarness,
  agentReleaseSql,
  approved,
  type HarnessRelease,
} from '../../../lib/harness-contract'
import type { HarnessDocker } from '../../../lib/harness-docker'
import { bindingDigest, loadBinding, volumeIdentity } from '../../../lib/workload-binding'
import { computerSeeds } from '../../compute/services/computer-control.service'
import { checkpointWorker } from './harness-checkpoint.service'

type Host = typeof hosts.$inferSelect
type Observation = {
  phase: Host['phase']
  revision: number | null
  releaseLease?: boolean
  idle?: boolean
}

async function observe(
  db: Database,
  host: Host,
  release: HarnessRelease | undefined,
  runtime: HarnessDocker,
  lease?: typeof leases.$inferSelect,
): Promise<Observation> {
  const current = await runtime.inspect(host.id)
  if (!host.userId || host.desired === 'stopped' || !release) {
    if (current) await runtime.remove(current.cid)
    return {
      phase: host.userId && host.desired === 'running' && !release ? 'failed' : 'stopped',
      revision: null,
    }
  }
  if (current?.lease && current.lease !== lease?.token) {
    await runtime.remove(current.cid)
    return { phase: 'starting', revision: null }
  }
  if (!current && lease?.runtimeOwner && host.desired === 'running')
    return { phase: 'starting', revision: null, releaseLease: true }
  if (current && !current.running) {
    await runtime.remove(current.cid)
    return {
      phase: host.desired === 'draining' ? 'stopped' : 'failed',
      revision: null,
      ...(lease?.runtimeOwner ? { releaseLease: true } : {}),
    }
  }
  const binding = agentHarness(release)
    ? await loadBinding(host.id, host.userId, release, db).catch(() => null)
    : undefined
  if (binding === null || (binding && !(await computerSeeds(db, [host.id]))(binding))) {
    if (current) await runtime.remove(current.cid)
    return { phase: host.desired === 'draining' ? 'stopped' : 'failed', revision: null }
  }
  const staleProject =
    current &&
    binding &&
    lease?.workspaceRevision &&
    (
      await db.execute(
        sql`select 1 from sandbox_snapshots where user_id=${binding.userId} and workspace_id=${binding.workspaceId} and revision>${lease.workspaceRevision} limit 1`,
      )
    ).length > 0
  const upgrade =
    current &&
    (staleProject ||
      current.revision !== host.revision ||
      current.image !== release.imageId ||
      current.binding !== (binding ? bindingDigest(binding) : undefined))
  if (host.desired === 'running' && (!current || upgrade)) await runtime.preflight(release)
  if (current) {
    const drain = host.desired === 'draining' || !!upgrade
    let state
    try {
      state = await runtime.check(current.cid, drain)
    } catch (err) {
      // A missing drain acknowledgement cannot prove the previous worker is idle.
      if (!drain && host.failures >= 2) await runtime.remove(current.cid)
      throw err
    }
    if (state.checkpoint) {
      if (
        !current.identity ||
        !current.volume ||
        !current.binding ||
        !/^[a-f0-9]{64}$/.test(current.identity)
      )
        throw Error('Missing checkpoint identity')
      await checkpointWorker(
        db,
        {
          userId: host.userId,
          hostingId: host.id,
          identity: current.identity,
          daemon: runtime.daemon,
          volume: current.volume,
        },
        state.checkpoint,
        current.cid,
        current.lease,
      )
      return { phase: drain ? 'draining' : 'starting', revision: current.revision }
    }
    if (drain) {
      if (state.accepting || state.active > 0)
        return { phase: 'draining', revision: current.revision }
      await runtime.remove(current.cid)
    } else if (!state.accepting && !state.initializing) {
      if (state.active > 0) return { phase: 'draining', revision: current.revision }
      await runtime.remove(current.cid)
    } else {
      if (
        state.harnessId !== release.harnessId ||
        state.harnessVersion !== release.harnessVersion ||
        state.sdkVersion !== release.sdkVersion
      ) {
        await runtime.remove(current.cid)
        throw Error('Harness identity mismatch')
      }
      return {
        phase: state.initializing ? 'starting' : 'ready',
        revision: host.revision,
        idle: state.active === 0,
      }
    }
  }
  if (host.desired === 'draining') return { phase: 'stopped', revision: null }
  if (lease?.runtimeOwner) return { phase: 'starting', revision: null, releaseLease: true }
  if (binding && (!lease || lease.identity !== volumeIdentity(binding)))
    return { phase: 'starting', revision: null, releaseLease: true }
  if (host.diskMiB) {
    const { cpu, memoryMiB, diskMiB, idleMinutes } = host
    await runtime.start(host.id, host.revision, release, binding, lease?.token, {
      cpu,
      memoryMiB,
      diskMiB,
      idleMinutes,
    })
  } else await runtime.start(host.id, host.revision, release, binding, lease?.token)
  return { phase: 'starting', revision: host.revision }
}

// Persist daemon affinity BEFORE side effects. If a supervisor dies after
// docker run, only that daemon may recover the named container.

export async function reconcileHosting(
  db: Database,
  runtime: HarnessDocker,
  catalog: Map<string, HarnessRelease>,
  users?: ReadonlySet<string>,
) {
  const claim = await db.transaction(async (tx) => {
    const [host] = await tx
      .select()
      .from(hosts)
      .where(
        and(
          or(
            and(
              isNull(hosts.daemon),
              sql`not exists (
              select 1 from cloud_hosting_revisions v
              where v.hosting_id=${hosts.id} and v.revision=${hosts.revision}
                and ${agentReleaseSql(sql`v.release`)} and ${hosts.desired}='running'
            )`,
            ),
            eq(hosts.daemon, runtime.daemon),
          ),
          or(ne(hosts.desired, 'stopped'), ne(hosts.phase, 'stopped'), isNotNull(hosts.daemon)),
          lte(hosts.nextCheck, sql`now()`),
        ),
      )
      .orderBy(hosts.nextCheck)
      .limit(1)
      .for('update', { skipLocked: true })
    if (!host) return
    await tx
      .update(hosts)
      .set({ daemon: runtime.daemon, nextCheck: sql`now()+interval '30 seconds'` })
      .where(eq(hosts.id, host.id))
    return host
  })
  if (!claim) return false
  return db.transaction(async (tx) => {
    const [host] = await tx
      .select()
      .from(hosts)
      .where(
        and(
          eq(hosts.id, claim.id),
          eq(hosts.daemon, runtime.daemon),
          eq(hosts.generation, claim.generation),
        ),
      )
      .for('update')
    if (!host) return true
    const [version] = await tx
      .select()
      .from(versions)
      .where(and(eq(versions.hostingId, host.id), eq(versions.revision, host.revision)))
    const [lease] = await tx
      .select()
      .from(leases)
      .where(
        and(
          eq(leases.hostingId, host.id),
          eq(leases.daemon, runtime.daemon),
          sql`${leases.expiresAt}>clock_timestamp()`,
        ),
      )
    // An expired worker cannot clear its token and bypass placement.
    if (!lease && host.desired === 'running' && agentHarness(version?.release)) {
      const [old] = await tx
        .select({ id: leases.hostingId })
        .from(leases)
        .where(eq(leases.hostingId, host.id))
      if (old) return true
    }
    let result: Observation
    try {
      const allowed = version && approved(catalog, version.release) ? version.release : undefined
      const revoked = host.userId && users && !users.has(host.userId)
      result = await observe(
        db,
        revoked ? { ...host, desired: 'stopped' } : host,
        allowed,
        runtime,
        lease,
      )
    } catch {
      result = { phase: 'failed', revision: null }
    }
    // The first ready heartbeat after startup or a checkpoint starts a fresh idle window.
    // Only request a drain on a fresh, accepting, inactive observation.
    const autoSleep =
      result.phase === 'ready' &&
      result.idle &&
      host.idleMinutes > 0 &&
      host.phase === 'ready' &&
      host.lastActiveAt !== null &&
      (
        await tx.execute<{ expired: boolean }>(
          sql`select clock_timestamp() >= ${host.lastActiveAt.toISOString()}::timestamptz+make_interval(mins=>${host.idleMinutes})
             and not exists(select 1 from cloud_agent_turns t join cloud_computers c on t.computer_id=c.id
             where c.hosting_id=${host.id} and t.status in ('queued','running','saving')) as expired`,
        )
      )[0]?.expired
    if (autoSleep) {
      await tx
        .update(hosts)
        .set({
          generation: host.generation + 1,
          desired: 'draining',
          phase: 'draining',
          sleeping: true,
          heartbeatAt: null,
          nextCheck: sql`clock_timestamp()`,
        })
        .where(eq(hosts.id, host.id))
      return true
    }
    const stopped = result.phase === 'stopped'
    if (
      stopped ||
      result.releaseLease ||
      (!agentHarness(version?.release) && result.phase === 'ready')
    )
      await tx.delete(leases).where(eq(leases.hostingId, host.id))
    const failures =
      result.phase === 'failed'
        ? Math.min(10, host.failures + 1)
        : result.phase === 'starting'
          ? host.failures
          : 0
    const delay =
      result.phase === 'failed' ? Math.min(60, 2 ** failures) : result.phase === 'ready' ? 5 : 1
    await tx
      .update(hosts)
      .set({
        lastActiveAt:
          result.phase === 'ready'
            ? result.idle && host.phase === 'ready' && host.lastActiveAt
              ? host.lastActiveAt
              : sql`clock_timestamp()`
            : null,
        desired: stopped ? 'stopped' : host.desired,
        daemon: stopped || result.releaseLease ? null : runtime.daemon,
        phase: result.phase,
        observedGeneration: host.generation,
        observedRevision: result.revision,
        heartbeatAt: result.phase === 'ready' ? sql`clock_timestamp()` : null,
        failures,
        nextCheck: sql`clock_timestamp()+make_interval(secs=>${delay})`,
      })
      .where(eq(hosts.id, host.id))
    return true
  })
}
