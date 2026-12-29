import { and, eq, isNotNull, sql, type SQLWrapper } from 'drizzle-orm'
import { channelMembers, channels, members } from '../../db/schema'

// Private inboxes predate the current IM model and can have stale public
// flags and memberships. Keep their history outside the live channel API.
const retiredInboxPrefix = 'shadow:buddy-inbox:'

export function isChannelTopic(topic: string) {
  return !topic.startsWith(retiredInboxPrefix)
}

export function visibleChannelTopic(topic: SQLWrapper = channels.topic) {
  return sql`(${topic} is null or ${topic} not like ${retiredInboxPrefix + '%'})`
}

export function spaceChannel() {
  return and(eq(channels.kind, 'server'), visibleChannelTopic())!
}

export function inSpace(serverId: string) {
  return and(spaceChannel(), eq(channels.serverId, serverId))!
}

// Callers join the current Space membership and supply a channel membership
// scoped to this viewer and channel. A Bot must be explicitly invited.
export function mayReadRoom(
  user: SQLWrapper,
  role: SQLWrapper,
  restricted: SQLWrapper,
  joined: SQLWrapper,
) {
  return sql`exists(select 1 from users viewer where viewer.id=${user}
      and viewer.suspended_at is null and (
        (${joined})
        or (not viewer.is_bot and (not ${restricted} or ${role} in ('owner','admin')))
      ))`
}

// SQL counterpart of channelDecision for discovery queries joining the
// viewer's current Space membership and optional channel membership.
export function readableSpaceChannel() {
  return and(
    spaceChannel(),
    eq(channels.isArchived, false),
    isNotNull(members.id),
    mayReadRoom(
      members.userId,
      members.role,
      channels.isPrivate,
      sql`${channelMembers.id} is not null and ${channelMembers.userId}=viewer.id and ${channelMembers.channelId}=${channels.id}`,
    ),
  )!
}
