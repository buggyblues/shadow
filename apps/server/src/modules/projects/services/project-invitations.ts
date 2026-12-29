import { and, eq, or, sql } from 'drizzle-orm'
import type { Database, DatabaseTransaction } from '../../../db'
import { projectInvitations as invitations, users } from '../../../db/schema'
import { apiError } from '../../../lib/api-error'
import type { AccountSession } from '../../identity/services/platform-account.service'
import { currentFriendship } from '../../social/friend-access'
import { invitationSource, invitationsReady, visibleInvitation } from '../invitation-policy'
import { projectSignal } from './project-channels'
import { lockProjectScope } from './project-services'

type Session = Pick<AccountSession, 'sessionId' | 'userId'>
type Row = typeof invitations.$inferSelect
type Target = {
  owner_id: string
  space_id: string | null
  project_generation: string
  name: string
}
const missing = () => apiError('PROJECT_INVITATION_NOT_FOUND', 404)
const unavailable = () => apiError('PROJECT_INVITATIONS_UNAVAILABLE', 503)

function receipt(row: Row) {
  return {
    id: row.id,
    projectId: row.projectKey,
    ownerId: row.ownerId,
    userId: row.guestId,
    role: 'viewer',
    status: row.status,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    respondedAt: row.respondedAt,
    revokedAt: row.revokedAt,
  }
}
async function installed(db: Pick<Database, 'execute'>) {
  const [check] = await db.execute<{ ready: boolean }>(sql`select (${invitationsReady}) as ready`)
  return !!check?.ready
}
async function target(tx: DatabaseTransaction, session: Session, key: string) {
  if (!(await installed(tx))) throw unavailable()
  if (!(await lockProjectScope(tx, session, key)))
    throw apiError('PROJECT_OR_RESOURCE_UNAVAILABLE', 404)
  const [current] = await tx.execute<Target>(sql`select owner_id,space_id,project_generation,name
    from application_project_targets_v1 where project_key=${key}`)
  if (!current) throw apiError('PROJECT_OR_RESOURCE_UNAVAILABLE', 404)
  return current
}

function matches(row: Row, project: Target) {
  return (
    row.ownerId === project.owner_id &&
    row.projectGeneration === project.project_generation &&
    row.spaceId === project.space_id
  )
}

async function requireRecipient(tx: DatabaseTransaction, owner: string, guest: string) {
  const eligible = await tx
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        or(eq(users.id, owner), eq(users.id, guest)),
        eq(users.isBot, false),
        sql`${users.suspendedAt} is null`,
      ),
    )
    .for('share')
  if (eligible.length !== 2) throw apiError('FRIENDSHIP_REQUIRED', 403)
  const friendship = await currentFriendship(tx, owner, guest)
  if (!friendship) throw apiError('FRIENDSHIP_REQUIRED', 403)
  return friendship
}

async function notify(tx: DatabaseTransaction, row: Row, accepted = false) {
  const [recipient, actor] = accepted ? [row.ownerId, row.guestId] : [row.guestId, row.ownerId]
  const kind = accepted ? 'project.accepted' : 'project.invited'
  const [entry] = await tx.execute<{ id: string | null }>(sql`select enqueue_notification_v1(
   ${recipient},${actor},${kind},${row.id}) as id`)
  if (!entry?.id) throw unavailable()
}

export async function listProjectInvitations(
  db: Database,
  userId: string,
  input: { direction: 'received' | 'sent'; limit: number; offset: number; projectId?: string },
) {
  if (!(await installed(db))) return { available: false, items: [], nextOffset: null }
  const mine =
    input.direction === 'sent' ? sql`i.owner_id=${userId}::uuid` : sql`i.guest_id=${userId}::uuid`
  const filter = input.projectId ? sql`and i.project_key=${input.projectId}` : sql``
  const rows = await db.execute(sql`select i.id,i.owner_id as "ownerId",i.guest_id as "userId",
    i.project_key as "projectId",t.name as "projectName",'viewer' as role,i.status,
    i.created_at as "createdAt",i.expires_at as "expiresAt",i.responded_at as "respondedAt",i.revoked_at as "revokedAt"
   from ${invitationSource} where ${mine} ${filter} and ${visibleInvitation}
   order by i.created_at desc,i.id limit ${input.limit + 1} offset ${input.offset}`)
  return {
    available: true,
    items: rows.slice(0, input.limit),
    nextOffset: rows.length > input.limit ? input.offset + input.limit : null,
  }
}

export async function inviteToProject(
  db: Database,
  session: Session,
  input: { clientId: string; projectId: string; userId: string },
) {
  return db.transaction(async (tx) => {
    const owner = session.userId
    const current = await target(tx, session, input.projectId)
    if (current.owner_id !== owner) throw apiError('PROJECT_OWNER_REQUIRED', 403)
    const guest = input.userId.toLowerCase()
    const friendId = await requireRecipient(tx, owner, guest)
    const request = and(eq(invitations.ownerId, owner), eq(invitations.requestId, input.clientId))
    async function replay() {
      const [previous] = await tx.select().from(invitations).where(request)
      if (!previous) return
      if (
        previous.projectKey !== input.projectId ||
        previous.guestId !== guest ||
        !matches(previous, current)
      )
        throw apiError('IDEMPOTENCY_KEY_CONFLICT', 409)
      return receipt(previous)
    }
    await tx.execute(sql`update project_invitations set status='expired'
     where owner_id=${owner}::uuid and guest_id=${guest}::uuid and project_key=${input.projectId}
     and status='pending' and (expires_at<=clock_timestamp() or friendship_id is distinct from ${friendId}::uuid)`)
    const prior = await replay()
    if (prior) return prior
    const existing = await tx.execute(sql`select 1 from studio_service_access_v1
    where project_key=${input.projectId} and actor_id=${guest}`)
    if (existing.length) throw apiError('PROJECT_ALREADY_JOINED', 409)
    const [row] = await tx
      .insert(invitations)
      .values({
        ownerId: owner,
        guestId: guest,
        friendshipId: friendId,
        requestId: input.clientId,
        spaceId: current.space_id,
        projectKey: input.projectId,
        projectGeneration: current.project_generation,
      })
      .onConflictDoNothing()
      .returning()
    if (!row) {
      const retry = await replay()
      if (retry) return retry
      throw apiError('PROJECT_INVITATION_EXISTS', 409)
    }
    await notify(tx, row)
    return receipt(row)
  })
}

export async function decideProjectInvitation(
  db: Database,
  session: Session,
  id: string,
  action: 'accept' | 'decline' | 'revoke',
) {
  return db.transaction(async (tx) => {
    const actor = session.userId
    const mine = and(
      eq(invitations.id, id),
      action === 'revoke'
        ? or(eq(invitations.ownerId, actor), eq(invitations.guestId, actor))
        : eq(invitations.guestId, actor),
    )
    const [initial] = await tx.select().from(invitations).where(mine)
    if (!initial) throw missing()
    let friend: string | undefined
    if (action === 'accept') {
      const current = await target(tx, session, initial.projectKey)
      if (!matches(initial, current)) throw missing()
      if (initial.status === 'pending') friend = await requireRecipient(tx, initial.ownerId, actor)
    } else {
      // A participant can withdraw a grant even during a creative-service outage.
      const live =
        await tx.execute(sql`select id from platform_account_sessions where id=${session.sessionId}
       and actor_id=${actor} and expires_at>clock_timestamp() for share`)
      if (!live.length) throw apiError('SESSION_REVOKED', 401)
    }
    const [row] = await tx.select().from(invitations).where(mine).for('update')
    if (!row) throw missing()
    const status = action === 'accept' ? 'accepted' : action === 'decline' ? 'declined' : 'revoked'
    if (row.status === status) return receipt(row)
    if (row.status !== 'pending' && !(action === 'revoke' && row.status === 'accepted'))
      throw apiError('PROJECT_INVITATION_CLOSED', 409)
    if (action === 'accept' && (!friend || row.friendshipId !== friend)) throw missing()
    if (action === 'accept') {
      // Membership may have been granted by the Space owner since the
      // invitation was sent. Do not create a second path around its revocation.
      const native = await tx.execute(sql`select 1 from studio_service_access_v1
        where project_key=${row.projectKey} and actor_id=${actor}`)
      if (native.length) throw apiError('PROJECT_ALREADY_JOINED', 409)
    }
    const now = sql`clock_timestamp()`
    const [result] = await tx
      .update(invitations)
      .set(
        action === 'revoke'
          ? { status: 'revoked', revokedBy: actor, revokedAt: now }
          : { status, respondedAt: now },
      )
      .where(
        and(
          mine,
          action === 'accept' ? sql`${invitations.expiresAt}>clock_timestamp()` : undefined,
        ),
      )
      .returning()
    if (!result) throw apiError('PROJECT_INVITATION_EXPIRED', 409)
    await tx.execute(sql`delete from notification_entries where resource_id=${row.id}
      and kind in ('project.invited','project.accepted')`)
    if (status === 'accepted' || row.status === 'accepted') {
      // Include the former guest. Notifications contain no private payload.
      await tx.execute(sql`select ${projectSignal(sql`recipient`)}
        from (values (${row.ownerId}::text),(${row.guestId}::text)) as recipients(recipient)`)
    }
    if (action === 'accept') {
      const active = await tx.execute(sql`select 1 from studio_service_access_v1
       where project_key=${result.projectKey} and actor_id=${actor}`)
      if (!active.length) throw unavailable()
      await notify(tx, result, true)
    }
    return receipt(result)
  })
}
