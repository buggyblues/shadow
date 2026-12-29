import { and, eq, or, sql } from 'drizzle-orm'
import type { DatabaseTransaction } from '../../db'
import { friendships } from '../../db/schema'
export const between = (first: string, second: string) =>
  or(
    and(eq(friendships.requesterId, first), eq(friendships.addresseeId, second)),
    and(eq(friendships.requesterId, second), eq(friendships.addresseeId, first)),
  )
export const pairKey = (first: string, second: string) =>
  'friends:' + [first.toLowerCase(), second.toLowerCase()].sort().join(':')

export async function currentFriendship(tx: DatabaseTransaction, first: string, second: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock_shared(hashtextextended(${pairKey(first, second)},0))`,
  )
  const pairs = await tx
    .select({ status: friendships.status, id: friendships.id })
    .from(friendships)
    .where(between(first, second))
    .for('share')
  if (pairs.some((p) => p.status === 'blocked')) return
  return pairs.find((p) => p.status === 'accepted')?.id
}
