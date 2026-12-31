import { randomUUID } from 'node:crypto'
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import {
  cloudComputers as computers,
  hostingRevisions,
  hostings,
  harnessLeases as leases,
  agentTurns as turns,
} from '../../../db/schema'
import { standard } from '../../../lib/computer-runtime'
import { approved, type HarnessRelease } from '../../../lib/harness-contract'
import { lockComputeOwner } from '../../../security/compute-account'
import { studioComputerBusy } from '../../compute/services/computer-control.service'
import { snapshotRow } from '../../storage/services/sandbox-workspace.service'
import { lockOwner } from '../../storage/services/workspace-quota.service'

type Store = Pick<Database, 'select' | 'execute' | 'update' | 'insert'>
type Turn = typeof turns.$inferSelect
type Input = {
  clientId: string
  text: string
  origin: Turn['origin']
  triggerId?: string
  applicationSessionId?: string
  messageId?: string
}
const pending = ['running', 'saving', 'queued'] as const
export function visibleTurn(row: Turn) {
  const {
    id,
    clientId,
    triggerId,
    messageId,
    origin,
    input,
    revision,
    status,
    activity,
    reply,
    checkpoint,
    createdAt,
    updatedAt,
  } = row
  return {
    id,
    clientId,
    triggerId,
    messageId,
    origin,
    input,
    revision,
    status,
    activity,
    reply,
    checkpoint,
    createdAt,
    updatedAt,
  }
}
export async function pendingTurns(tx: Store, id: string) {
  const [busy] = await tx
    .select({ id: turns.id })
    .from(turns)
    .where(and(eq(turns.computerId, id), inArray(turns.status, [...pending])))
    .limit(1)
  return !!busy
}
export async function listTurns(tx: Store, userId: string, id: string, before?: string) {
  const [project] = await tx
    .select({ id: computers.id })
    .from(computers)
    .where(and(eq(computers.id, id), eq(computers.userId, userId), isNull(computers.destroyedAt)))
  if (!project) return null
  const rows = await tx
    .select()
    .from(turns)
    .where(
      and(
        eq(turns.computerId, id),
        eq(turns.userId, userId),
        before
          ? sql`(${turns.createdAt},${turns.id}) < (select created_at,id from cloud_agent_turns where computer_id=${id} and id=${before})`
          : undefined,
      ),
    )
    .orderBy(desc(turns.createdAt), desc(turns.id))
    .limit(31)
  return { turns: rows.slice(0, 30).map(visibleTurn), next: rows.length > 30 ? rows[29]?.id : null }
}

// Caller opens the transaction. All ingress paths use this exact provision/wake and receipt logic.
export async function enqueueTurn(
  tx: Store,
  userId: string,
  id: string,
  release: HarnessRelease,
  revision?: number,
  input?: Input,
) {
  if (!(await lockComputeOwner(tx, userId))) return { error: 'not_found' } as const
  const [project] = await tx
    .select()
    .from(computers)
    .where(and(eq(computers.id, id), eq(computers.userId, userId), isNull(computers.destroyedAt)))
    .for('update')
  if (!project?.workspaceId) return { error: 'not_found' } as const
  if (project.hostingId && !project.agentEnabled) return { error: 'hosting_in_use' } as const
  if (await studioComputerBusy(tx, id)) return { error: 'hosting_in_use' } as const
  if (input) {
    const [prior] = await tx
      .select()
      .from(turns)
      .where(and(eq(turns.computerId, id), eq(turns.clientId, input.clientId)))
    if (prior)
      return prior.input === input.text &&
        prior.origin === input.origin &&
        prior.applicationSessionId === (input.applicationSessionId ?? null) &&
        prior.triggerId === (input.triggerId ?? null) &&
        prior.messageId === (input.messageId ?? null) &&
        (revision === undefined || prior.revision === revision)
        ? ({ turn: visibleTurn(prior), replayed: true } as const)
        : ({ error: 'key_conflict' } as const)
    const [full] = await tx
      .select({ id: turns.id })
      .from(turns)
      .where(and(eq(turns.computerId, id), inArray(turns.status, [...pending])))
      .limit(1)
      .offset(19)
    if (full) return { error: 'queue_full' } as const
  }
  const [host] = project.hostingId
    ? await tx
        .select()
        .from(hostings)
        .where(and(eq(hostings.id, project.hostingId), eq(hostings.userId, userId)))
        .for('update')
    : []
  if (
    project.hostingId &&
    (!host ||
      host.desired === 'draining' ||
      (host.desired === 'stopped' && (host.phase !== 'stopped' || host.daemon)))
  )
    return { error: 'agent_busy' } as const
  if (host) {
    const [current] = await tx
      .select()
      .from(hostingRevisions)
      .where(
        and(eq(hostingRevisions.hostingId, host.id), eq(hostingRevisions.revision, host.revision)),
      )
    if (!current || !approved(new Map([[release.releaseId, release]]), current.release))
      return { error: 'release_revoked' } as const
  }
  await lockOwner(tx, userId)
  const head = await snapshotRow(tx, userId, project.workspaceId)
  if (!head || (revision !== undefined && head.revision !== revision))
    return { error: 'stale_workspace' } as const
  const hostingId = host?.id ?? randomUUID()
  if (!host) {
    await tx.insert(hostings).values({
      id: hostingId,
      userId,
      name: head.name,
      ...standard,
      cpu: 1,
      idleMinutes: 15,
      desired: 'running',
      phase: 'starting',
    })
    await tx.insert(hostingRevisions).values({ hostingId, revision: 1, release })
    await tx
      .update(computers)
      .set({ hostingId, agentEnabled: true, seedRevision: head.revision })
      .where(eq(computers.id, id))
  } else if (host.desired === 'stopped') {
    await tx
      .update(hostings)
      .set({
        generation: host.generation + 1,
        desired: 'running',
        phase: 'starting',
        sleeping: false,
        failures: 0,
        nextCheck: sql`clock_timestamp()`,
        lastActiveAt: null,
        heartbeatAt: null,
      })
      .where(eq(hostings.id, host.id))
  }
  if (!input) return { hostingId, replayed: !!host } as const
  const [row] = await tx
    .insert(turns)
    .values({
      computerId: id,
      userId,
      clientId: input.clientId,
      triggerId: input.triggerId,
      applicationSessionId: input.applicationSessionId,
      messageId: input.messageId,
      origin: input.origin,
      input: input.text,
      revision: head.revision,
    })
    .returning()
  if (!row) throw Error('Missing agent receipt')
  return { turn: visibleTurn(row), replayed: false } as const
}

export async function cancelTurn(tx: Store, userId: string, id: string, turnId: string) {
  const [project] = await tx
    .select()
    .from(computers)
    .where(and(eq(computers.id, id), eq(computers.userId, userId), isNull(computers.destroyedAt)))
    .for('update')
  if (!project?.hostingId || !project.agentEnabled) return null
  // Same lock order as checkpoint and event delivery. A cancelled worker cannot
  // continue to publish private state or uncommitted filesystem changes.
  await tx
    .select({ token: leases.token })
    .from(leases)
    .where(eq(leases.hostingId, project.hostingId))
    .for('update')
  const [row] = await tx
    .select()
    .from(turns)
    .where(and(eq(turns.computerId, id), eq(turns.id, turnId), eq(turns.userId, userId)))
    .for('update')
  if (!row) return null
  if (row.status === 'cancelled') return { turn: visibleTurn(row) }
  if (row.status !== 'running' && row.status !== 'queued') return { error: 'already_finished' }
  if (row.lease)
    await tx
      .update(leases)
      .set({ expiresAt: sql`clock_timestamp()` })
      .where(and(eq(leases.hostingId, project.hostingId), eq(leases.token, row.lease)))
  const [cancelled] = await tx
    .update(turns)
    .set({ status: 'cancelled', updatedAt: sql`clock_timestamp()` })
    .where(eq(turns.id, row.id))
    .returning()
  if (!cancelled) throw Error('Lost cancellation')
  return { turn: visibleTurn(cancelled) }
}
