import { type SQL, sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import {
  invitationSource,
  visibleInvitation,
  invitationsReady,
} from '../../projects/invitation-policy'
import { sealInboxToken } from './notification-center-tokens'
import type { AccountSession } from '../../identity/services/platform-account.service'

type Store = Pick<Database, 'execute'>
export type InboxSession = Pick<AccountSession, 'userId' | 'sessionId'>
export type Sources = {
  invitations?: boolean
  project: boolean
  community: boolean
  account: boolean
}

// Fresh installations start the account service before the creative schema.
// Cache only successful installation checks, never sessions or visibility.
export async function notificationSources(db: Store) {
  const [ready] = await db.execute<Sources>(sql`
    SELECT (${invitationsReady}) as invitations, to_regclass(format('%I.studio_service_access_v1',current_schema())) IS NOT NULL
        AND to_regclass(format('%I.project_channel_reads',current_schema())) IS NOT NULL AS project,
      to_regclass(format('%I.application_notifications_v1',current_schema())) IS NOT NULL AS community,
      to_regclass(format('%I.notification_account_visible_v1',current_schema())) IS NOT NULL AS account`)
  return ready
}

// A source delivers an immutable resource reference, never arbitrary text,
// URLs, payloads or recipient-controlled actions. List, count and both read
// operations must use the same authorization predicates. Add a cloud or bot
// event only with a stable ID and actual occurrence time, a live permission
// check and a resolvable destination. Polling last activity is not delivery.
const project = sql`
  SELECT e.id,e.position,e.read_at,e.kind,e.created_at,e.actor_id,
    'project' AS source,a.name AS title,left(m.content,140) AS preview,
    jsonb_build_object('type','project','projectId',a.project_key,
      'channelId',c.project_channel_key,'channelName',c.name,'messageId',m.id) AS target
  FROM entries e
  JOIN messages m ON m.id=CASE WHEN e.kind IN ('project.reply','project.mention') THEN e.resource_id::uuid END
    AND m.author_id=e.actor_id AND m.project_request_id IS NOT NULL AND m.project_deleted_at IS NULL
  JOIN channels c ON c.id=m.channel_id AND c.kind='project' AND NOT c.is_archived
  JOIN studio_service_access_v1 a ON a.project_key=c.project_key AND a.actor_id=e.recipient_id::text
  JOIN studio_service_access_v1 sender ON sender.project_key=c.project_key AND sender.actor_id=e.actor_id::text
  WHERE (e.kind='project.mention' AND e.recipient_id=ANY(m.project_mentions)
    OR e.kind='project.reply' AND EXISTS(
      SELECT 1 FROM messages parent WHERE parent.channel_id=c.id AND parent.id=m.reply_to_id
        AND parent.author_id=e.recipient_id AND parent.project_request_id IS NOT NULL
        AND parent.project_deleted_at IS NULL))
`
const community = sql`
  SELECT e.id,e.position,e.read_at,e.kind,e.created_at,e.actor_id,
    'community' AS source,a.title,a.preview,a.target
  FROM entries e JOIN application_notifications_v1 a ON a.id=e.id AND a.recipient_id=e.recipient_id
`

const account = sql`
  SELECT e.id,e.position,e.read_at,e.kind,e.created_at,e.actor_id,
    'account' AS source,a.title,a.preview,a.target
  FROM entries e JOIN notification_account_visible_v1 a ON a.id=e.id AND a.recipient_id=e.recipient_id
`

const invitations = sql`
  SELECT e.id,e.position,e.read_at,e.kind,e.created_at,e.actor_id,
    'account' AS source,t.name AS title,NULL::text AS preview,
    jsonb_build_object('type','projectInvitation','invitationId',i.id,'projectId',i.project_key) as target
    FROM entries e JOIN (${invitationSource}) on i.id::text=e.resource_id
    WHERE ${visibleInvitation} AND (
      (e.kind='project.invited' AND i.status='pending' AND i.guest_id=e.recipient_id AND i.owner_id=e.actor_id)
      OR (e.kind='project.accepted' AND i.status='accepted' AND i.owner_id=e.recipient_id AND i.guest_id=e.actor_id)
    )`
function visible(userId: string, sources: Sources) {
  const branches: SQL[] = []
  if (sources.project) branches.push(project)
  if (sources.invitations) branches.push(invitations)
  if (sources.community) branches.push(community)
  if (sources.account) branches.push(account)
  if (!branches.length) throw Error('Notification sources unavailable')
  return sql`
    entries AS NOT MATERIALIZED (
      SELECT id,recipient_id,position,read_at,kind,created_at,actor_id,resource_id
      FROM notification_entries WHERE recipient_id=${userId}::uuid
    ), visible AS NOT MATERIALIZED (
      SELECT v.id,v.position,v.read_at,v.kind,v.created_at,v.source,v.preview,
        p.payload->>'name' AS actor_name,coalesce(v.title,p.payload->>'name') AS title,
        CASE WHEN v.kind='creator.followed' THEN jsonb_build_object('type','creator','handle',p.handle)
          ELSE v.target END AS target
      FROM (${sql.join(branches, sql` UNION ALL `)}) v JOIN platform_creators p ON p.id=v.actor_id::text
    )`
}
const currentSession = (session: InboxSession) => sql`
  FROM platform_account_sessions WHERE actor_id=${session.userId} AND id=${session.sessionId}
    AND expires_at>clock_timestamp()`

type PageInput = { limit: number; unreadOnly: boolean; before?: string }
type Entry = {
  id: string
  source: 'project' | 'community' | 'account'
  kind: string
  read: boolean
  createdAt: string
  actorName: string
  title: string
  preview: string | null
  target: Record<string, string | null>
}
export async function listNotifications(
  db: Store,
  session: InboxSession,
  sources: Sources,
  { limit, unreadOnly, before }: PageInput,
) {
  const items =
    limit === 0
      ? sql`'[]'::jsonb`
      : sql`(
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'position',position::text,'id',id,'source',source,'kind',kind,'read',read_at IS NOT NULL,
      'createdAt',created_at,'actorName',actor_name,'title',title,'preview',preview,'target',target
    ) ORDER BY position DESC),'[]'::jsonb) FROM (
      SELECT * FROM visible
      WHERE true ${before ? sql`AND position<${before}::bigint` : sql``}
        ${unreadOnly ? sql`AND read_at IS NULL` : sql``}
      ORDER BY position DESC LIMIT ${limit + 1}
    ) page)`
  const [result] = await db.execute<{
    items: Array<Entry & { position: string }>
    unreadCount: number
    latest: string | null
  }>(sql`
    WITH ${visible(session.userId, sources)}, unread AS (
      SELECT count(*)::int AS total,max(position)::text AS latest FROM visible WHERE read_at IS NULL
    )
    SELECT ${items} AS items, (SELECT total FROM unread) AS "unreadCount", (SELECT latest FROM unread) AS latest
    ${currentSession(session)}`)
  if (!result) return
  const { items: rows, unreadCount, latest } = result
  return {
    items: rows.slice(0, limit).map(({ position: _position, ...item }) => item),
    nextCursor:
      rows.length > limit
        ? sealInboxToken(session, unreadOnly ? 'unread' : 'all', rows[limit - 1]!.position)
        : null,
    unreadCount,
    watermark: limit && !before && latest ? sealInboxToken(session, 'watermark', latest) : null,
  }
}

class ExpiredSession extends Error {}

export async function acknowledgeNotifications(
  db: Database,
  session: InboxSession,
  sources: Sources,
  scope: { id: string } | { through: string },
) {
  return db
    .transaction(async (tx) => {
      // Serialize against account revocation; the update rechecks the session
      // and source access. A receipt never modifies a project or a task.
      const [live] = await tx.execute(sql`SELECT 1 ${currentSession(session)} FOR SHARE`)
      if (!live) return
      const allowed = visible(session.userId, sources)
      const filter =
        'id' in scope
          ? sql`id=${scope.id}::uuid`
          : sql`position<=${scope.through}::bigint AND read_at IS NULL`
      const [result] = await tx.execute<{ found: boolean; updated: number }>(sql`
      WITH ${allowed}, targets AS (
        SELECT id FROM visible WHERE ${filter}
      ), changed AS (
        UPDATE notification_entries e SET read_at=statement_timestamp()
        FROM targets t WHERE e.id=t.id AND e.recipient_id=${session.userId}::uuid AND e.read_at IS NULL
          AND EXISTS(SELECT 1 ${currentSession(session)}) RETURNING e.id
      )
      SELECT EXISTS(SELECT 1 FROM targets) AS found,(SELECT count(*)::int FROM changed) AS updated`)
      if (!result) throw Error('Notification update unavailable')
      if ('id' in scope && !result.found) return null
      const [count] = await tx.execute<{ unreadCount: number }>(sql`
      WITH ${allowed}
      SELECT (SELECT count(*)::int FROM visible WHERE read_at IS NULL) AS "unreadCount"
      ${currentSession(session)}`)
      // A row lock can outlive the credential. Roll back instead of
      // committing a receipt for a session that expired while waiting.
      if (!count) throw new ExpiredSession()
      return { updated: result.updated, unreadCount: count.unreadCount }
    })
    .catch((error: unknown) => {
      if (error instanceof ExpiredSession) return undefined
      throw error
    })
}
