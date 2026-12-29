import { sessionActor } from './actor'
import { asc, eq, inArray } from 'drizzle-orm'
import type { DatabaseExecutor, DatabaseTransaction } from '../db'
import { users } from '../db/schema'
import { apiError } from '../lib/api-error'
import type { Actor } from './actor'

// Serialize account changes before writing idempotency records, grants or balances.
// Lock both parties in UUID order and recheck a delegated operator's role in this transaction.
export async function lockEconomyAccount(
  tx: DatabaseTransaction,
  userId: string,
  operator?: Actor,
) {
  const own = operator && sessionActor(operator)
  const rows = await tx
    .select({
      id: users.id,
      admin: users.isAdmin,
      suspendedAt: users.suspendedAt,
      bot: users.isBot,
      economy: users.economyStatus,
    })
    .from(users)
    .where(inArray(users.id, own ? [userId, own.userId] : [userId]))
    .orderBy(asc(users.id))
    .for('no key update')
  if (own) {
    const current = rows.find((row) => row.id === own.userId)
    if (!current?.admin || current.suspendedAt || current.bot || current.economy !== 'normal')
      throw apiError('ADMIN_REQUIRED', 403)
  }
  const user = rows.find((row) => row.id === userId)
  if (!user || user.bot) throw apiError('ACCOUNT_NOT_FOUND', 404)
  return user
}

export async function requireEconomyActivity(db: DatabaseExecutor, userId: string) {
  const [user] = await db
    .select({ status: users.economyStatus, suspendedAt: users.suspendedAt })
    .from(users)
    .where(eq(users.id, userId))
    .for('share')
  if (user?.status !== 'normal' || user.suspendedAt) throw apiError('ECONOMY_USER_RESTRICTED', 403)
}
