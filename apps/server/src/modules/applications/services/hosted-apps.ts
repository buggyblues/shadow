import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import type { z } from 'zod'
import type { Database } from '../../../db'
import {
  HostedAppError,
  type HostedAppInput,
  type hostedAppQuery,
} from '../../../lib/hosted-app-contract'
import { prepareAssets, renderAssets, retainAssets } from './hosted-assets'
import type { AccountSession } from '../../identity/services/platform-account.service'
import {
  lockOwner,
  type WorkspaceTransaction,
} from '../../storage/services/workspace-quota.service'

type Release = {
  id: string
  ownerId: string
  title: string
  kind: 'game' | 'app'
  description: string
  width: number
  height: number
  entry: string
  visibility: 'private' | 'community'
  createdAt: string
  revokedAt: string | null
  playPath: string
}
const fields = sql`a.id,a.owner_id AS "ownerId",a.title,a.kind,a.description,a.width,a.height,
   a.entry,a.visibility,a.created_at AS "createdAt",a.revoked_at AS "revokedAt",a.play_path AS "playPath"`
function missing(): never {
  throw new HostedAppError(404, 'RELEASE_UNAVAILABLE')
}

async function live(tx: WorkspaceTransaction, session: AccountSession) {
  const rows = await tx.execute(sql`SELECT 1 FROM platform_account_sessions
    WHERE id=${session.sessionId} AND actor_id=${session.userId} FOR SHARE`)
  if (!rows.length) throw new HostedAppError(401, 'AUTHENTICATION_REQUIRED')
}
async function owned(tx: WorkspaceTransaction, id: string, user: string) {
  const [release] = await tx.execute<Release>(sql`SELECT ${fields} FROM hosted_app_publications_v1 a
    WHERE a.id=${id}::uuid AND a.owner_id=${user}::uuid AND a.revoked_at IS NULL`)
  return release ?? missing()
}

export async function createRelease(db: Database, session: AccountSession, input: HostedAppInput) {
  const user = session.userId,
    id = randomUUID()
  const assets = await prepareAssets(db, user, input.source)
  return db.transaction(async (tx) => {
    await live(tx, session)
    await retainAssets(tx, user, assets)
    await tx.execute(sql`INSERT INTO hosted_apps(id,user_id,title,kind,description,width,height,entry)
     VALUES(${id}::uuid,${user}::uuid,${input.title},${input.kind},${input.description},
       ${input.width},${input.height},${assets.entry})`)
    await tx.execute(sql`INSERT INTO hosted_app_objects(release_id,user_id,manifest)
     VALUES(${id}::uuid,${user}::uuid,${JSON.stringify(assets.manifest)}::jsonb)`)
    return owned(tx, id, user)
  })
}
export async function listReleases(
  db: Database,
  user: string,
  query: z.infer<typeof hostedAppQuery>,
) {
  const { after, kind, visibility, limit } = query
  const items = await db.execute<Release>(sql`SELECT ${fields} FROM hosted_app_publications_v1 a
    WHERE a.owner_id=${user}::uuid AND a.revoked_at IS NULL
      ${after ? sql`AND a.id>${after}::uuid` : sql``}
      ${kind ? sql`AND a.kind=${kind}` : sql``}
      ${visibility ? sql`AND a.visibility=${visibility}` : sql``}
   ORDER BY a.id LIMIT ${limit + 1}`)
  return {
    items: items.slice(0, limit),
    nextCursor: items.length > limit ? items[limit - 1]!.id : null,
  }
}
export async function changeRelease(
  db: Database,
  session: AccountSession,
  id: string,
  action: 'publish' | 'revoke',
) {
  return db.transaction(async (tx) => {
    await live(tx, session)
    const user = session.userId
    // Serialize with community publication and withdrawal, even across API processes.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'hosted-app:' + id},0))`)
    const current = await owned(tx, id, user)
    if (action === 'revoke') {
      await lockOwner(tx, user)
      await tx.execute(sql`UPDATE hosted_apps SET revoked_at=clock_timestamp()
        WHERE id=${id}::uuid AND user_id=${user}::uuid AND revoked_at IS NULL`)
      return current
    }
    if (current.kind !== 'game') throw new HostedAppError(409, 'NOT_A_GAME')
    if (current.visibility === 'community') return current
    await tx.execute(sql`UPDATE hosted_apps SET visibility='community'
      WHERE id=${id}::uuid AND user_id=${user}::uuid AND revoked_at IS NULL`)
    return owned(tx, id, user)
  })
}

// A community publication is a live, revocable relationship. A game visibility
// flag on its own never grants access, including during a partial deployment.
async function readable(db: Database, id: string, user?: string, content = false) {
  const [schema] = await db.execute<{ ready: boolean }>(sql`SELECT
    to_regclass(format('%I.community_playable_games_v1',current_schema())) IS NOT NULL AS ready`)
  const published = schema?.ready
    ? sql`(a.visibility='community' AND a.kind='game' AND EXISTS(
    SELECT 1 FROM community_playable_games_v1 p WHERE p.release_id=a.id AND p.author_id=a.owner_id::text))`
    : sql`false`
  const [row] = await db.execute<Release & { manifest?: unknown }>(sql`SELECT ${fields}
   ${content ? sql`,o.manifest` : sql``} FROM hosted_app_publications_v1 a
   ${content ? sql`JOIN hosted_app_objects o ON o.release_id=a.id AND o.user_id=a.owner_id` : sql``}
   WHERE a.id=${id}::uuid AND a.revoked_at IS NULL AND
     (a.owner_id=${user ?? null}::uuid OR ${published})`)
  return row ?? missing()
}
export function getRelease(db: Database, id: string, user?: string) {
  return readable(db, id, user)
}
export async function playRelease(db: Database, id: string, user?: string) {
  const release = await readable(db, id, user, true)
  const page = await renderAssets(release.ownerId, release.entry, release.manifest)
  // A download can overlap a withdrawal. Check again before delivering bytes.
  await readable(db, id, user)
  return page
}
