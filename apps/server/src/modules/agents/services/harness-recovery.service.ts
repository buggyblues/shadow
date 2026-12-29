import { and, eq, sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import { harnessLeases, hostingRevisions, hostings } from '../../../db/schema'
import { approved, type HarnessRelease } from '../../../lib/harness-contract'
import type { HarnessDocker } from '../../../lib/harness-docker'
import { matchBinding, nodeBindings, volumeIdentity } from '../../../lib/workload-binding'
import { workspaceBucket } from '../../../lib/workspace-objects'
import { fits, liveNodes, placementLock } from '../../compute/services/compute-capacity'
import { computerSeeds } from '../../compute/services/computer-control.service'
import { latestCheckpoint } from './harness-checkpoint.service'
import {
  leaseExpiry,
  offerKey,
  studioPlacement,
  workerCredential,
} from './harness-scheduler.service'

// A stale heartbeat never proves the old Docker daemon stopped. Only an
// operator who has fenced it may transfer a still-affine hosting.
export async function recoverHosting(
  db: Database,
  runtime: HarnessDocker,
  catalog: Map<string, HarnessRelease>,
  users: ReadonlySet<string>,
  input: { hostingId: string; generation: number; ticket: string; source: string; fenced: boolean },
) {
  return db.transaction(async (tx) => {
    const [host] = await tx
      .select()
      .from(hostings)
      .where(eq(hostings.id, input.hostingId))
      .for('update')
    if (
      !host?.userId ||
      !users.has(host.userId) ||
      host.generation !== input.generation ||
      input.source === runtime.daemon
    )
      throw Error('Invalid owner, generation or target')
    if (host.daemon !== null) {
      if (
        !input.fenced ||
        host.daemon !== input.source ||
        (host.heartbeatAt && host.heartbeatAt.getTime() > Date.now() - 60000)
      )
        throw Error('Drain the old host or verify fencing first')
    } else if (host.phase !== 'stopped' || host.desired !== 'stopped')
      throw Error('Pending hosting transition')
    const [lease] = await tx
      .select({
        live: sql<boolean>`${harnessLeases.expiresAt}>clock_timestamp()`,
        studio: sql<boolean>`${harnessLeases.studioCredentialHash} is not null`,
      })
      .from(harnessLeases)
      .where(eq(harnessLeases.hostingId, host.id))
      .for('update')
    if (lease?.live) throw Error('Worker lease still active')
    if (lease) await tx.delete(harnessLeases).where(eq(harnessLeases.hostingId, host.id))
    const [version] = await tx
      .select()
      .from(hostingRevisions)
      .where(
        and(eq(hostingRevisions.hostingId, host.id), eq(hostingRevisions.revision, host.revision)),
      )
    if (!version || !approved(catalog, version.release)) throw Error('Unapproved release')
    const binding = await nodeBindings(tx, host.id)
      .then((all) => matchBinding(all, host.id, host.userId!, version.release))
      .catch(() => null)
    if (!binding || !(await computerSeeds(tx, [host.id]))(binding))
      throw Error('Missing target binding')
    const head = await latestCheckpoint(tx, {
      userId: host.userId,
      hostingId: host.id,
      identity: volumeIdentity(binding),
    })
    if (
      !head ||
      head.ticket !== input.ticket ||
      head.daemon !== input.source ||
      head.manifest.bucket !== workspaceBucket()
    )
      throw Error('Checkpoint mismatch')
    if (await runtime.inspect(host.id)) throw Error('Target already occupied')
    await runtime.preflight(version.release)
    await tx.execute(placementLock)
    const [available] = await tx.execute<{
      computerId: string | null
    }>(sql`with ${liveNodes} select s.computer_id as "computerId"
    from live n join cloud_hostings h on h.id=${host.id}
    join cloud_hosting_revisions r on r.hosting_id=h.id and r.revision=h.revision
    left join cloud_studio_hostings s on s.hosting_id=h.id
    where n.daemon=${runtime.daemon} and n.expires_at>clock_timestamp()
    and n.offers->>${offerKey(binding)}=${head.identity}
    and ${fits} and ${studioPlacement}`)
    if (
      !available ||
      Boolean(binding.studio) !== Boolean(available.computerId) ||
      (lease?.studio && !available.computerId)
    )
      throw Error('Target offline or at capacity')
    const granted = await tx
      .insert(harnessLeases)
      .values({
        hostingId: host.id,
        daemon: runtime.daemon,
        identity: head.identity,
        ...workerCredential(host.id, available.computerId),
        expiresAt: leaseExpiry,
      })
      .returning({ id: harnessLeases.hostingId })
    if (!granted.length) throw Error('Studio authorization changed')
    const generation = host.generation + 1
    await tx
      .update(hostings)
      .set({
        daemon: runtime.daemon,
        desired: 'running',
        sleeping: false,
        lastActiveAt: null,
        generation,
        phase: 'starting',
        nextCheck: sql`now()`,
        failures: 0,
        heartbeatAt: null,
        observedRevision: null,
        observedGeneration: null,
      })
      .where(eq(hostings.id, host.id))
    return { hostingId: host.id, generation, checkpoint: head.revision, target: runtime.daemon }
  })
}
