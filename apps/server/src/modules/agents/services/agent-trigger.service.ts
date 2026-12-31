import { and, eq, isNull, sql } from 'drizzle-orm'
import type { z } from 'zod'
import type { Database } from '../../../db'
import {
  cloudComputers as projects,
  agentTriggers as triggers,
  agentTurns as turns,
} from '../../../db/schema'
import {
  type createTrigger,
  digest,
  issueTriggerSecret,
  triggerReceipt,
  type updateTrigger,
} from '../../../lib/agent-triggers'
import { type HarnessRelease, harnessCatalog } from '../../../lib/harness-contract'
import { computerAgentRelease, matchesCredential, turnInput } from '../../../lib/project-agent'
import { codeUsers } from '../../../lib/sandbox-contract'
import { workspaceBucket } from '../../../lib/workspace-objects'
import { lockComputeOwner } from '../../../security/compute-account'
import { mayReadRoom, visibleChannelTopic } from '../../messaging/channel-visibility'
import { enqueueTurn } from '../../projects/services/project-agent.service'

type Store = Pick<Database, 'execute' | 'insert' | 'update' | 'delete' | 'select'>
type Trigger = typeof triggers.$inferSelect
type Policy = (userId: string) => HarnessRelease | undefined
export function triggerPolicy(catalog = harnessCatalog()): Policy {
  const accounts = codeUsers(process.env.SHADOW_SANDBOX_USERS ?? '')
  const hosts = codeUsers(process.env.SHADOW_HARNESS_USERS ?? '')
  const code = codeUsers()
  const release = computerAgentRelease(catalog)
  return (id) =>
    accounts.includes(id) && hosts.includes(id) && code.includes(id) && workspaceBucket()
      ? release
      : undefined
}
function visible({ userId: _user, secretDigest: _digest, ...row }: Trigger) {
  return row
}
const missing = { error: 'not_found' } as const
const conflict = { error: 'trigger_conflict' } as const
const scope = (id: string, userId: string) =>
  and(eq(projects.id, id), eq(projects.userId, userId), isNull(projects.destroyedAt))
async function lockProject(tx: Store, id: string, userId: string) {
  if (!(await lockComputeOwner(tx, userId))) return null
  const [project] = await tx.select().from(projects).where(scope(id, userId)).for('update')
  return project?.workspaceId ? project : null
}
export async function projectTriggers(tx: Store, id: string, userId: string) {
  const [project] = await tx.select({ id: projects.id }).from(projects).where(scope(id, userId))
  if (!project) return missing
  const rows = await tx
    .select()
    .from(triggers)
    .where(and(eq(triggers.computerId, id), eq(triggers.userId, userId)))
    .orderBy(triggers.createdAt)
  return { triggers: rows.map(visible) }
}

// Match IM read permissions without implicitly joining channels. Only the
// owner's own text can be dispatched. Neither history nor attachments are copied.
export async function availableRooms(
  tx: Pick<Database, 'execute'>,
  userId: string,
  channelId?: string,
) {
  const rooms = await tx.execute<{
    channelId: string
    channelName: string
    serverName: string
    serverSlug: string
    computerId: string | null
    triggerId: string | null
    projectName: string | null
    active: boolean | null
  }>(sql`
 select ch.id as "channelId",ch.name as "channelName",s.name as "serverName",coalesce(s.slug,s.id::text) as "serverSlug",
 c.id as "computerId",t.id as "triggerId",t.active,
 (select name from sandbox_snapshots where user_id=${userId} and workspace_id=c.workspace_id order by revision desc limit 1) as "projectName"
 from channels ch join servers s on s.id=ch.server_id join members m on m.server_id=s.id and m.user_id=${userId}
 left join cloud_agent_triggers t on t.user_id=${userId} and t.channel_id=ch.id and t.kind='im'
 left join cloud_computers c on c.id=t.computer_id and c.user_id=${userId} and c.destroyed_at is null
 where ch.kind='server' and ch.type='text' and not ch.is_archived and ${visibleChannelTopic(sql`ch.topic`)} and
 ${mayReadRoom(
   sql`m.user_id`,
   sql`m.role`,
   sql`ch.is_private`,
   sql`exists(select 1 from channel_members cm where cm.user_id=m.user_id and cm.channel_id=ch.id ${channelId ? sql`for share` : sql``})`,
 )}
 ${channelId ? sql`and ch.id=${channelId}` : sql``}
 order by (c.id is null),s.name,ch.name,ch.id limit 500 ${channelId ? sql`for share of m,ch` : sql``}`)
  return { rooms: [...rooms] }
}
export async function addTrigger(
  tx: Store,
  id: string,
  userId: string,
  data: z.infer<typeof createTrigger>,
) {
  const project = await lockProject(tx, id, userId)
  if (!project) return missing
  if (project.hostingId && !project.agentEnabled) return { error: 'hosting_in_use' }
  const limit = await tx
    .select({ id: triggers.id })
    .from(triggers)
    .where(eq(triggers.computerId, id))
    .offset(9)
    .limit(1)
  if (limit.length) return { error: 'trigger_limit' }
  if (data.kind === 'im' && !(await availableRooms(tx, userId, data.channelId)).rooms.length)
    return missing
  const secret = data.kind === 'webhook' ? issueTriggerSecret() : undefined
  const [created] = await tx
    .insert(triggers)
    .values({
      computerId: id,
      userId,
      ...data,
      secretDigest: secret ? digest(secret) : null,
      nextRunAt:
        data.kind === 'schedule'
          ? sql`clock_timestamp()+make_interval(mins=>${data.intervalMinutes})`
          : null,
    })
    .onConflictDoNothing()
    .returning()
  return created ? { trigger: visible(created), secret } : conflict
}

async function lockTrigger(tx: Store, id: string, userId: string, triggerId: string) {
  const project = await lockProject(tx, id, userId)
  if (!project) return
  const [trigger] = await tx
    .select()
    .from(triggers)
    .where(
      and(eq(triggers.id, triggerId), eq(triggers.userId, userId), eq(triggers.computerId, id)),
    )
    .for('update')
  return trigger
}
export async function changeTrigger(
  tx: Store,
  id: string,
  userId: string,
  triggerId: string,
  input: z.infer<typeof updateTrigger>,
) {
  const current = await lockTrigger(tx, id, userId, triggerId)
  if (!current) return missing
  if (input.version !== current.version) return conflict
  if (input.action === 'remove') {
    await tx.delete(triggers).where(eq(triggers.id, triggerId))
    return { removed: true }
  }
  if (input.action === 'rotate' && current.kind !== 'webhook') return conflict
  if (
    (input.action === 'resume' && (current.active || current.issue === 'rotation_required')) ||
    (input.action === 'pause' && !current.active)
  )
    return conflict
  const secret = input.action === 'rotate' ? issueTriggerSecret() : undefined
  const active = input.action === 'rotate' ? current.active : input.action === 'resume'
  const [updated] = await tx
    .update(triggers)
    .set({
      active,
      version: current.version + 1,
      issue: null,
      secretDigest: secret ? digest(secret) : current.secretDigest,
      nextRunAt:
        active && current.intervalMinutes
          ? sql`clock_timestamp()+make_interval(mins=>${current.intervalMinutes})`
          : null,
    })
    .where(eq(triggers.id, triggerId))
    .returning()
  if (!updated) throw Error('Lost trigger')
  return { trigger: visible(updated), secret }
}

async function dispatch(
  tx: Store,
  t: Trigger,
  release: HarnessRelease,
  receipt: string,
  prompt = t.prompt,
  messageId?: string,
) {
  const clientId = triggerReceipt(t.id, receipt)
  const result = await enqueueTurn(tx, t.userId, t.computerId, release, undefined, {
    text: prompt,
    origin: t.kind,
    triggerId: t.id,
    messageId,
    clientId,
  })
  if (result.error) return { error: result.error }
  if (!result.turn) throw Error('Missing trigger receipt')
  if (!result.replayed)
    await tx
      .update(triggers)
      .set({ lastRunAt: sql`clock_timestamp()`, lastTurnId: result.turn.id, issue: null })
      .where(eq(triggers.id, t.id))
  return { turnId: result.turn.id, replayed: result.replayed }
}

export async function delegateMessage(
  tx: Store,
  userId: string,
  id: string,
  triggerId: string,
  release: HarnessRelease,
  messageId: string,
  expected: string,
) {
  const trigger = await lockTrigger(tx, id, userId, triggerId)
  if (!trigger?.active || trigger.kind !== 'im' || !trigger.channelId) return missing
  const [message] = await tx.execute<{
    content: string
  }>(sql`select content from messages where channel_id=${trigger.channelId} and author_id=${userId}
 and id=${messageId} and thread_id is null for share`)
  if (!message || !(await availableRooms(tx, userId, trigger.channelId)).rooms.length)
    return missing
  if (message.content !== expected || !turnInput.shape.text.safeParse(expected).success)
    return conflict
  return dispatch(tx, trigger, release, messageId, expected, messageId)
}

// A webhook is an opaque button, never a remote prompt or a read capability.
export async function fireWebhook(
  tx: Store,
  triggerId: string,
  key: string,
  event: string,
  policy: Policy,
) {
  const [row] = await tx
    .select()
    .from(triggers)
    .where(and(eq(triggers.id, triggerId), eq(triggers.kind, 'webhook')))
  const valid = (r?: Trigger) =>
    !!r?.active && !!r.secretDigest && matchesCredential(digest(key), r.secretDigest)
  if (!row || !valid(row)) return missing
  const release = policy(row.userId)
  if (!release) return missing
  const current = await lockTrigger(tx, row.computerId, row.userId, triggerId)
  if (!current || !valid(current)) return missing
  const [prior] = await tx
    .select({ id: turns.id })
    .from(turns)
    .where(
      and(
        eq(turns.computerId, row.computerId),
        eq(turns.triggerId, row.id),
        eq(turns.clientId, triggerReceipt(row.id, event)),
      ),
    )
  if (prior) return { turnId: prior.id, replayed: true }
  const [tooSoon] = await tx.execute(
    sql`select id from cloud_agent_triggers where id=${triggerId} and last_run_at>clock_timestamp()-interval '60 seconds'`,
  )
  if (tooSoon) return { error: 'rate_limited' }
  return dispatch(tx, current, release, event)
}

export async function runDueTriggers(db: Database, policy: Policy, limit = 25) {
  let picked = 0
  for (; picked < limit; picked++) {
    const found = await db.transaction(async (tx) => {
      const [due] = await tx.execute<{ id: string; userId: string; computerId: string }>(sql`
      select t.id,t.user_id as "userId",c.id as "computerId" from cloud_agent_triggers t
      join cloud_computers c on t.computer_id=c.id and t.user_id=c.user_id and c.destroyed_at is null
      join users u on u.id=t.user_id and u.suspended_at is null and not u.is_bot
      where t.kind='schedule' and t.active and t.next_run_at<=clock_timestamp()
      order by t.next_run_at,t.id limit 1 for update of c skip locked`)
      if (!due) return false
      const t = await lockTrigger(tx, due.computerId, due.userId, due.id)
      if (!t?.nextRunAt || !t.intervalMinutes || !t.active) return true
      const release = policy(t.userId)
      const [busy] = await tx.execute(
        sql`select id from cloud_agent_turns where trigger_id=${t.id} and status in ('running','saving','queued') limit 1`,
      )
      const result = !release
        ? { error: 'agent_disabled' }
        : busy
          ? { error: 'still_running' }
          : await dispatch(tx, t, release, t.nextRunAt.toISOString())
      // Advance from the original time, skipping missed periods after a restart.
      await tx.execute(sql`update cloud_agent_triggers set
     next_run_at=next_run_at+make_interval(mins=>interval_minutes*(1+greatest(0,floor(extract(epoch from (clock_timestamp()-next_run_at))/(60*interval_minutes))::integer))),
     issue=${result.error ?? null} where id=${t.id}`)
      return true
    })
    if (!found) break
  }
  return picked
}
