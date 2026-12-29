import { sql } from 'drizzle-orm'
import type { Database, DatabaseTransaction } from '../../../db'
import { apiError } from '../../../lib/api-error'
import { currentAudience } from '../data/conversation-audience'

type Session = { userId: string; sessionId: string }
type Room = { channelId: string; threadId?: string }
type State = {
  throughMessageId: string | null
  readAt: Date | null
  latestMessageId: string | null
  firstUnreadId: string | null
  unreadCount: number
  hasMoreUnread: boolean
}

const scope = (room: Room) => sql`m.channel_id=${room.channelId}::uuid
  AND ${room.threadId ? sql`m.thread_id=${room.threadId}::uuid` : sql`m.thread_id IS NULL`}
  AND m.project_request_id IS NULL AND m.project_deleted_at IS NULL`

// Match the microsecond precision and UUID tie-break of both history queries.
// Never round trip an ordering timestamp through a JavaScript Date.
async function advance(tx: DatabaseTransaction, userId: string, room: Room, messageId: string) {
  const index = room.threadId
    ? sql`(thread_id,channel_id,user_id) WHERE thread_id IS NOT NULL`
    : sql`(channel_id,user_id) WHERE thread_id IS NULL`
  const [result] = await tx.execute<{ found: boolean }>(sql`
    WITH anchor AS (
      SELECT m.id,m.created_at,m.channel_id,m.thread_id
      FROM messages m WHERE m.id=${messageId}::uuid AND ${scope(room)} FOR SHARE
    ), advanced AS (
      INSERT INTO conversation_reads AS r(user_id,channel_id,thread_id,through_message_id,through_created_at)
      SELECT ${userId}::uuid,channel_id,thread_id,id,created_at FROM anchor
      ON CONFLICT ${index} DO UPDATE SET
        through_message_id=excluded.through_message_id,
        through_created_at=excluded.through_created_at,read_at=clock_timestamp()
      WHERE (r.through_created_at,r.through_message_id)<(excluded.through_created_at,excluded.through_message_id)
    )
    SELECT EXISTS(SELECT 1 FROM anchor) AS found`)
  if (!result?.found) throw apiError('MESSAGE_NOT_FOUND', 404)
}

async function state(tx: DatabaseTransaction, userId: string, room: Room) {
  const [result] = await tx.execute<State>(sql`
    WITH boundary AS (
      SELECT through_created_at,through_message_id,read_at FROM conversation_reads
      WHERE channel_id=${room.channelId}::uuid AND user_id=${userId}::uuid
        AND ${room.threadId ? sql`thread_id=${room.threadId}::uuid` : sql`thread_id IS NULL`}
    ), unread AS (
      SELECT m.id,m.created_at FROM messages m WHERE ${scope(room)}
        AND m.author_id IS DISTINCT FROM ${userId}::uuid
        AND (m.created_at,m.id) > (coalesce((SELECT through_created_at FROM boundary),'-infinity'::timestamptz),
          coalesce((SELECT through_message_id FROM boundary),'00000000-0000-0000-0000-000000000000'::uuid))
      ORDER BY m.created_at,m.id LIMIT 1001
    )
    SELECT (SELECT through_message_id FROM boundary) AS "throughMessageId",
      (SELECT read_at FROM boundary) AS "readAt",
      (SELECT m.id FROM messages m WHERE ${scope(room)} ORDER BY m.created_at DESC,m.id DESC LIMIT 1) AS "latestMessageId",
      (SELECT id FROM unread ORDER BY created_at,id LIMIT 1) AS "firstUnreadId",
      least(count(*)::int,1000) AS "unreadCount",count(*)>1000 AS "hasMoreUnread" FROM unread`)
  if (!result) throw apiError('CONVERSATION_READ_UNAVAILABLE', 500)
  return { ...room, ...result }
}

async function authorize(tx: DatabaseTransaction, session: Session, room: Room) {
  const readers = await currentAudience(tx, room.channelId, [session.sessionId])
  if (readers.get(session.sessionId) !== session.userId)
    throw apiError('CONVERSATION_NOT_FOUND', 404)
}

export class ConversationReadsService {
  constructor(private deps: { db: Database }) {}

  async progress(session: Session, room: Room, messageId?: string) {
    return this.deps.db.transaction(async (tx) => {
      await authorize(tx, session, room)
      if (room.threadId) {
        const [thread] = await tx.execute(sql`SELECT 1 FROM threads
          WHERE id=${room.threadId}::uuid AND channel_id=${room.channelId}::uuid FOR SHARE`)
        if (!thread) throw apiError('THREAD_NOT_FOUND', 404)
      }
      if (messageId) await advance(tx, session.userId, room, messageId)
      const result = await state(tx, session.userId, room)
      // A competing receipt can hold the write lock past session revocation.
      // Recheck both the device and the room after any wait, before commit.
      await authorize(tx, session, room)
      return result
    })
  }
}
