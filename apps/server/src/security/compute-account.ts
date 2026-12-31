import { sql, type SQLWrapper } from 'drizzle-orm'
import type { Database } from '../db'

// Authorization for new work. Saving an already-started call uses its original
// lease proof and must remain possible while the owner is suspended.
export async function lockComputeOwner(tx: Pick<Database, 'execute'>, userId: string) {
  const [owner] = await tx.execute(
    sql`select id from users where id=${userId} and not is_bot and suspended_at is null for share`,
  )
  return !!owner
}

export function activeComputeOwner(id: string | SQLWrapper, since?: string | null) {
  return sql`exists(select 1 from users u where u.id=${id} and not u.is_bot and u.suspended_at is null
 ${since === undefined ? sql`` : sql`and u.delegations_revoked_at is not distinct from ${since}::timestamptz`})`
}
