import { visibleChannelTopic } from '../channel-visibility'
import { sql, type SQL } from 'drizzle-orm'
import type { DatabaseExecutor } from '../../../db'
import { type ChannelFacts, channelDecision } from '../channel-policy'

type Candidate = ChannelFacts & {
  userId: string
  sessionId: string
  channelId: string
  serverRole: string | null
  joined: boolean
  isBot: boolean
  blocked: boolean
}

// Resolve a whole batch under one PostgreSQL snapshot. Only the session
// projection sees cookie state. Subscribing never joins a channel.
export async function currentAudience(db: DatabaseExecutor, channelId: string, sessions: string[]) {
  const audience = new Map<string, string>()
  if (!sessions.length) return audience
  const ids = sql.join(
    [...new Set(sessions)].map((id) => sql`${id}`),
    sql`,`,
  )
  return permitted(
    db,
    sql`${channelId}::uuid`,
    sql`
    SELECT id,actor_id::uuid AS actor_id FROM platform_account_sessions
      WHERE id IN (${ids}) AND expires_at>clock_timestamp()`,
  )
}

export type SocketGrant = {
  id: string
  userId: string
  sessionId?: string
  kind: 'browser' | 'device' | 'agent'
}
export type ConversationRoom = { kind: 'thread' | 'channel'; id: string }

// The transport supplies only authenticated identities. Agent token rotation is
// checked separately before this query. Session and grant checks share a snapshot.
export async function currentRoomAudience(
  db: DatabaseExecutor,
  room: ConversationRoom,
  candidates: SocketGrant[],
) {
  const channel =
    room.kind === 'thread'
      ? sql`(SELECT channel_id FROM threads WHERE id=${room.id})`
      : sql`${room.id}::uuid`
  return permitted(
    db,
    channel,
    sql`
    SELECT r.id,r."userId" AS actor_id FROM jsonb_to_recordset(${JSON.stringify(candidates)}::jsonb)
      AS r(id text,"userId" uuid,"sessionId" text,kind text)
    WHERE (r.kind='browser' AND EXISTS(
        SELECT 1 FROM platform_account_sessions a WHERE a.id=r."sessionId"
         AND a.actor_id=r."userId"::text AND a.expires_at>clock_timestamp()))
      OR (r.kind='device' AND EXISTS(
        SELECT 1 FROM user_sessions d JOIN users u ON u.id=d.user_id AND NOT u.is_bot AND u.suspended_at IS NULL
        WHERE d.id=r."sessionId"::uuid AND d.user_id=r."userId" AND d.revoked_at IS NULL))
      OR r.kind='agent'
  `,
  )
}

async function permitted(db: DatabaseExecutor, channel: SQL, principals: SQL) {
  const audience = new Map<string, string>()
  for (const row of await permittedRows(db, sql`c.id=${channel}`, principals))
    audience.set(row.sessionId, row.userId)
  return audience
}

export async function activeSubscriptions(db: DatabaseExecutor, userId: string) {
  const rows = await permittedRows(
    db,
    sql`c.id=s.channel_id`,
    sql`
    SELECT channel_id,user_id AS actor_id,id FROM channel_members WHERE user_id=${userId}`,
  )
  return rows.map(({ channelId, serverId }) => ({ channelId, serverId }))
}

async function permittedRows(db: DatabaseExecutor, scope: SQL, principals: SQL) {
  const rows = await db.execute<Candidate>(sql`
    SELECT s.id AS "sessionId", s.actor_id AS "userId", c.id AS "channelId", c.kind,
      c.server_id AS "serverId", c.is_private AS "isPrivate",
      c.dm_user_a_id AS "dmUserAId", c.dm_user_b_id AS "dmUserBId",
      principal.is_bot AS "isBot",m.role AS "serverRole", cm.id IS NOT NULL AS joined,
      c.kind='dm' AND EXISTS(
        SELECT 1 FROM friendships f WHERE f.status='blocked' AND (
          (f.requester_id=c.dm_user_a_id AND f.addressee_id=c.dm_user_b_id)
          OR (f.requester_id=c.dm_user_b_id AND f.addressee_id=c.dm_user_a_id)
        )
      ) AS blocked
    FROM (${principals}) s
    JOIN users principal ON principal.id=s.actor_id::uuid
    JOIN channels c ON ${scope} AND c.kind IN ('dm','server') AND NOT c.is_archived AND ${visibleChannelTopic(sql`c.topic`)}
    LEFT JOIN members m ON m.server_id=c.server_id AND m.user_id=s.actor_id::uuid
    LEFT JOIN channel_members cm ON cm.channel_id=c.id AND cm.user_id=s.actor_id::uuid
  `)
  return rows.filter(
    (row) =>
      channelDecision(row, row.userId, row.serverRole, row.joined, row.blocked, row.isBot).ok,
  )
}
