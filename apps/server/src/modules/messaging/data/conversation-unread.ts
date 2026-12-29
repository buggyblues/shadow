import { type SQL, sql } from 'drizzle-orm'

type Scope = { channelId: string | SQL; threadId?: string }
export const scope = (room: Scope) => sql`m.channel_id=${room.channelId}::uuid
  AND ${room.threadId ? sql`m.thread_id=${room.threadId}::uuid` : sql`m.thread_id IS NULL`}
  AND m.project_request_id IS NULL AND m.project_deleted_at IS NULL`

// A single statement for the entire DM list. Use the same cursor and
// exclusions as an open conversation, including ties at one microsecond.
export function unreadMessages(userId: string, room: Scope) {
  return sql`WITH boundary AS (
      SELECT through_created_at,through_message_id,read_at FROM conversation_reads
      WHERE channel_id=${room.channelId}::uuid AND user_id=${userId}::uuid
        AND ${room.threadId ? sql`thread_id=${room.threadId}::uuid` : sql`thread_id IS NULL`}
    ), unread AS (
      SELECT m.id,m.created_at FROM messages m WHERE ${scope(room)}
        AND m.author_id IS DISTINCT FROM ${userId}::uuid
        AND (m.created_at,m.id) > (coalesce((SELECT through_created_at FROM boundary),'-infinity'::timestamptz),
          coalesce((SELECT through_message_id FROM boundary),'00000000-0000-0000-0000-000000000000'::uuid))
      ORDER BY m.created_at,m.id LIMIT 1001
    )`
}

export function directUnreadCount(userId: string) {
  return sql<number>`(${unreadMessages(userId, { channelId: sql`"channels"."id"` })} SELECT least(count(*)::int,1000) FROM unread)`.mapWith(
    Number,
  )
}
