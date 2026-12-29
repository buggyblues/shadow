import { and, eq, isNull, or, sql } from 'drizzle-orm'
import type { DatabaseTransaction } from '../../db'
import { accountAvatars, users } from '../../db/schema'

import { thumbnail, avatarAlias } from '../../lib/avatar-url'
export { isPublicAvatar } from '../../lib/avatar-url'

export class InvalidAvatar extends Error {
  readonly code = 'INVALID_AVATAR'
  readonly status = 400
  constructor() {
    super('Invalid avatar')
  }
}

export async function ownedAvatar(tx: DatabaseTransaction, userId: string, value: string) {
  const mediaId = thumbnail.exec(value)?.[1]
  if (mediaId) {
    // The creative service owns its media. Only its explicit projection can authorize a thumbnail.
    if (
      !(
        await tx.execute(
          sql`SELECT to_regclass(format('%I.application_avatar_ownership_v1',current_schema())) AS assets`,
        )
      )[0]?.assets
    )
      throw new InvalidAvatar()
    const asset = await tx.execute(
      sql`SELECT 1 FROM application_avatar_ownership_v1 WHERE id=${mediaId} AND owner_id=${userId} FOR UPDATE`,
    )
    if (!asset.length) throw new InvalidAvatar()
    return value
  }
  const id = avatarAlias.exec(value)?.[1]
  if (!id) throw new InvalidAvatar()
  const [asset] = await tx
    .select({ id: accountAvatars.id })
    .from(accountAvatars)
    .innerJoin(users, eq(users.id, accountAvatars.userId))
    .where(
      and(
        eq(accountAvatars.userId, userId),
        eq(accountAvatars.id, id),
        or(
          isNull(accountAvatars.legacySource),
          and(
            eq(accountAvatars.legacySource, 'user'),
            eq(accountAvatars.legacySubject, userId),
            eq(users.avatarUrl, sql`'/api/avatars/' || ${accountAvatars.id}::text`),
          ),
        ),
      ),
    )
    .for('share', { of: accountAvatars })
    .limit(1)
  if (!asset) throw new InvalidAvatar()
  return '/api/avatars/' + asset.id
}

// The browser and SDK profile routes share the same user row,
// owner check and write transaction. A display name never selects an identity.
export async function writeProfile(
  tx: DatabaseTransaction,
  userId: string,
  patch: { name?: string; avatarUrl?: string | null },
) {
  const avatarUrl =
    patch.avatarUrl == null ? patch.avatarUrl : await ownedAvatar(tx, userId, patch.avatarUrl)
  const [user] = await tx
    .update(users)
    .set({ displayName: patch.name, avatarUrl, updatedAt: sql`clock_timestamp()` })
    .where(and(eq(users.id, userId), eq(users.isBot, false)))
    .returning()
  return user
}
