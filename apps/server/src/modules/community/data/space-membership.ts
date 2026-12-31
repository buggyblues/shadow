import { visibleChannelTopic } from '../../messaging/channel-visibility'
import { and, eq, sql } from 'drizzle-orm'
import type { DatabaseTransaction } from '../../../db'
import { channelMembers, members, serverJoinRequests, users } from '../../../db/schema'

/** All invitation, public, official Space and review paths share one grant.
 * Bots join specific channels only. Replaying a grant cannot re-subscribe a
 * member to channels they deliberately left. */
export async function grantSpaceMembership(
  tx: DatabaseTransaction,
  serverId: string,
  userId: string,
) {
  const [user] = await tx.select({ bot: users.isBot }).from(users).where(eq(users.id, userId))
  if (!user) throw Object.assign(new Error('User not found'), { status: 404 })
  if (user.bot)
    throw Object.assign(new Error('Use Bot installation for Bot membership'), { status: 403 })
  const [member] = await tx
    .insert(members)
    .values({ serverId, userId, role: 'member' })
    .onConflictDoNothing({ target: [members.serverId, members.userId] })
    .returning()
  if (!member) return null
  await tx.execute(sql`
    INSERT INTO ${channelMembers}(channel_id,user_id)
    SELECT c.id,u.id FROM channels c JOIN users u ON u.id=${userId}
    WHERE c.server_id=${serverId} AND c.kind='server'
      AND NOT c.is_private AND NOT c.is_archived AND NOT u.is_bot
      AND c.name NOT LIKE 'space-app:%'
      AND ${visibleChannelTopic(sql`c.topic`)}
    ON CONFLICT DO NOTHING
  `)
  return member
}

/** Lock the Space grant first so a concurrent channel approval either commits
 * before cleanup or observes that the applicant is no longer a member. */
export async function revokeSpaceMembership(
  tx: DatabaseTransaction,
  serverId: string,
  userId: string,
) {
  const [member] = await tx
    .select()
    .from(members)
    .where(and(eq(members.serverId, serverId), eq(members.userId, userId)))
    .for('update')
  if (!member) return []
  if (member.role === 'owner')
    throw Object.assign(new Error('Owner cannot leave the server'), { status: 400 })
  const removed = await tx.execute<{ id: string }>(sql`
    DELETE FROM channel_members cm USING channels c
    WHERE cm.channel_id=c.id AND c.kind='server' AND c.server_id=${serverId}
      AND cm.user_id=${userId} RETURNING cm.channel_id AS id
  `)
  await tx.execute(sql`
    UPDATE channel_join_requests r SET status='rejected',reviewed_at=now(),reviewed_by=NULL
    FROM channels c WHERE r.channel_id=c.id AND c.kind='server' AND c.server_id=${serverId}
      AND r.user_id=${userId} AND r.status='pending'
  `)
  await tx
    .update(serverJoinRequests)
    .set({ status: 'rejected', reviewedAt: new Date(), reviewedBy: null })
    .where(
      and(
        eq(serverJoinRequests.serverId, serverId),
        eq(serverJoinRequests.userId, userId),
        eq(serverJoinRequests.status, 'pending'),
      ),
    )
  await tx.delete(members).where(eq(members.id, member.id))
  return Array.from(removed, (r) => ({ id: r.id }))
}
// The caller holds the Agent lock shared with installation. Revoking access
// leaves the Agent, its tokens, workspace and other Spaces untouched.
export async function revokeExcludedMemberships(
  tx: DatabaseTransaction,
  userId: string,
  allowed: (serverId: string) => boolean,
) {
  const current = await tx
    .select({ serverId: members.serverId })
    .from(members)
    .where(eq(members.userId, userId))
    .orderBy(members.serverId)
  for (const row of current)
    if (!allowed(row.serverId)) await revokeSpaceMembership(tx, row.serverId, userId)
}
