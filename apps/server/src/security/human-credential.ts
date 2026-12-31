import { and, eq, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { Database, DatabaseExecutor } from '../db'
import { userSessions as s, users as u } from '../db/schema'
import type { Actor } from './actor'

// Direct requests have already proved token expiry. A delegated read must
// independently establish that a session or scoped PAT is still current.
export const liveUserSession = and(eq(u.isBot, false), isNull(u.suspendedAt), isNull(s.revokedAt))
export async function liveDevice(db: Pick<Database, 'select'>, userId: string, sessionId: string) {
  if (
    !z.string().uuid().safeParse(userId).success ||
    !z.string().uuid().safeParse(sessionId).success
  )
    return false
  const [row] = await db
    .select({ id: s.id })
    .from(s)
    .innerJoin(u, eq(u.id, s.userId))
    .where(and(eq(s.id, sessionId), eq(s.userId, userId), liveUserSession))
  return !!row
}

// Join laterally against the calling query's user row u. Include the current
// PAT scope in the revision so changing it invalidates existing delegations.
export function humanCredentialSource(kind: string) {
  if (kind === 'user')
    return sql`
    select s.id as key,'' as revision
    from user_sessions s left join account_browser_sessions b on b.session_id=s.id
    where s.user_id=u.id and not u.is_bot and s.revoked_at is null
    and greatest(s.credential_expires_at,b.expires_at)>clock_timestamp()
  `
  if (kind === 'pat')
    return sql`
    select t.id as key,t.scope as revision from api_tokens t
    where t.user_id=u.id and not u.is_bot and not t.revoked
     and (t.expires_at is null or t.expires_at>clock_timestamp())
  `
  return null
}
export async function credentialRevision(
  db: DatabaseExecutor,
  userId: string,
  kind: string,
  key: string,
) {
  const source = humanCredentialSource(kind)
  if (!source || !key) return null
  const [credential] = await db.execute<{ revision: string }>(sql`
    select source.revision from users u cross join lateral (${source}) source
    where u.id=${userId} and u.suspended_at is null and source.key::text=${key} limit 1`)
  return credential?.revision ?? null
}

export async function delegatedCredential(db: DatabaseExecutor, actor: Actor) {
  const key = actor.kind === 'user' ? actor.sessionId : actor.kind === 'pat' ? actor.tokenId : null
  if (!key || (actor.kind !== 'user' && actor.kind !== 'pat')) return null
  const revision = await credentialRevision(db, actor.userId, actor.kind, key)
  return revision === null ? null : { kind: actor.kind, key, revision }
}
