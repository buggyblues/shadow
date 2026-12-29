import { and, eq, exists, notExists, or, isNotNull } from 'drizzle-orm'
import type { DatabaseExecutor } from '../../../db'
import { channels, channelMembers, friendships, members } from '../../../db/schema'
import { readableSpaceChannel } from '../channel-visibility'

export function readableDirect(db: DatabaseExecutor, userId: string) {
  return and(
    eq(channels.kind, 'dm'),
    eq(channels.isArchived, false),
    isNotNull(channels.dmUserAId),
    isNotNull(channels.dmUserBId),
    exists(
      db
        .select({ id: channelMembers.id })
        .from(channelMembers)
        .where(and(eq(channelMembers.channelId, channels.id), eq(channelMembers.userId, userId))),
    ),
    or(eq(channels.dmUserAId, userId), eq(channels.dmUserBId, userId)),
    notExists(
      db
        .select({ id: friendships.id })
        .from(friendships)
        .where(
          and(
            eq(friendships.status, 'blocked'),
            or(
              and(
                eq(friendships.requesterId, channels.dmUserAId),
                eq(friendships.addresseeId, channels.dmUserBId),
              ),
              and(
                eq(friendships.requesterId, channels.dmUserBId),
                eq(friendships.addresseeId, channels.dmUserAId),
              ),
            ),
          ),
        ),
    ),
  )
}

// Embed the query in the message statement. Do not carry a previously read
// collection of channel IDs across changes of membership or a direct block.
export function readableConversationIds(db: DatabaseExecutor, userId: string, serverId?: string) {
  return db
    .select({ id: channels.id })
    .from(channels)
    .leftJoin(members, and(eq(channels.serverId, members.serverId), eq(members.userId, userId)))
    .leftJoin(
      channelMembers,
      and(eq(channelMembers.channelId, channels.id), eq(channelMembers.userId, userId)),
    )
    .where(
      serverId
        ? and(eq(channels.serverId, serverId), readableSpaceChannel())
        : or(readableSpaceChannel(), readableDirect(db, userId)),
    )
}
