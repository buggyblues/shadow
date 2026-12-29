import { and, asc, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import type { Database, DatabaseTransaction } from '../../../db'
import { friendships, users } from '../../../db/schema'
import { apiError } from '../../../lib/api-error'

import { between, pairKey } from '../friend-access'

async function lockPair(tx: DatabaseTransaction, first: string, second: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${pairKey(first, second)},0))`)
  return tx.select().from(friendships).where(between(first, second)).for('update')
}

async function requireActivePair(tx: DatabaseTransaction, first: string, second: string) {
  const active = await tx
    .select({ id: users.id })
    .from(users)
    .where(and(inArray(users.id, [first, second]), isNull(users.suspendedAt)))
    .orderBy(asc(users.id))
    .for('share')
  if (active.length !== 2) throw apiError('CONTACT_NOT_FOUND', 404)
}

export class FriendshipDao {
  constructor(private deps: { db: Database }) {}

  private get db() {
    return this.deps.db
  }

  // Search only public names, never email or presence. Literal substring
  // matching keeps underscores and percent signs out of SQL pattern syntax.
  async suggestions(viewer: string, q: string, handle: boolean) {
    const needle = sql`lower(${q}::text)`
    const username = sql`lower(${users.username})`
    const name = sql`lower(coalesce(${users.displayName},''))`
    const match = sql`strpos(${username},${needle})>0`
    return this.db
      .select({
        id: users.id,
        username: users.username,
        displayName: users.displayName,
        avatarUrl: users.avatarUrl,
      })
      .from(users)
      .where(
        and(
          ne(users.id, viewer),
          isNull(users.suspendedAt),
          eq(users.isBot, false),
          ne(users.economyStatus, 'banned'),
          handle ? match : or(match, sql`strpos(${name},${needle})>0`),
          sql`not exists (select 1 from friendships f where f.status='blocked'
          and ((f.requester_id=${viewer} and f.addressee_id=${users.id})
          or (f.addressee_id=${viewer} and f.requester_id=${users.id})))`,
        ),
      )
      .orderBy(
        sql`case when ${username}=${needle} then 0 when ${name}=${needle} then 1
        when strpos(${username},${needle})=1 then 2 when strpos(${name},${needle})=1 then 3 else 4 end`,
        users.username,
        users.id,
      )
      .limit(10)
  }

  async isBlocked(userAId: string, userBId: string, tx?: DatabaseTransaction) {
    // When authorizing a transfer, protect an absent row as well. A
    // concurrent block must serialize before or after the whole transfer.
    if (tx)
      await tx.execute(
        sql`select pg_advisory_xact_lock_shared(hashtextextended(${pairKey(userAId, userBId)},0))`,
      )
    const query = (tx ?? this.db)
      .select({ id: friendships.id })
      .from(friendships)
      .where(and(eq(friendships.status, 'blocked'), between(userAId, userBId)))
      .limit(1)
    const rows = await (tx ? query.for('share') : query)
    return rows.length > 0
  }

  // Serialize opposite-direction requests without changing historical relationship IDs.
  async request(requesterId: string, addresseeId: string) {
    return this.db.transaction(async (tx) => {
      await requireActivePair(tx, requesterId, addresseeId)
      const records = await lockPair(tx, requesterId, addresseeId)
      if (records.some((r) => r.status === 'blocked'))
        throw Object.assign(new Error('User unavailable'), { status: 403 })
      const prior = records[0]
      if (!prior) {
        const [created] = await tx
          .insert(friendships)
          .values({ requesterId, addresseeId, status: 'pending' })
          .returning()
        return created
      }
      if (prior.status === 'accepted' || prior.requesterId === requesterId)
        throw Object.assign(
          new Error(
            prior.status === 'accepted' ? 'Already friends' : 'Friend request already sent',
          ),
          { status: 409 },
        )
      const [accepted] = await tx
        .update(friendships)
        .set({ status: 'accepted', updatedAt: new Date() })
        .where(eq(friendships.id, prior.id))
        .returning()
      return accepted
    })
  }

  async setBlock(actor: string, peer: string, blocked: boolean) {
    await this.db.transaction(async (tx) => {
      const records = await lockPair(tx, actor, peer)
      const owned = records.find((r) => r.blockedById === actor)
      if (!blocked) {
        if (owned)
          await tx
            .delete(friendships)
            .where(and(eq(friendships.id, owned.id), eq(friendships.blockedById, actor)))
        return
      }
      if (owned) return
      if (records.some((r) => r.status === 'blocked' && !r.blockedById))
        throw apiError('CONTACT_RESTRICTED', 409)
      // Discard the old relationship on block. Neither direction is
      // implicitly restored on unblock. Leave a peer's own block intact.
      await tx
        .delete(friendships)
        .where(and(between(actor, peer), ne(friendships.status, 'blocked')))
      await tx
        .insert(friendships)
        .values({ requesterId: actor, addresseeId: peer, status: 'blocked', blockedById: actor })
    })
  }

  async cancelSent(actor: string, id: string) {
    const [deleted] = await this.db
      .delete(friendships)
      .where(
        and(
          eq(friendships.id, id),
          eq(friendships.status, 'pending'),
          eq(friendships.requesterId, actor),
        ),
      )
      .returning({ id: friendships.id })
    if (!deleted) throw apiError('FRIEND_REQUEST_NOT_FOUND', 404)
  }

  async blockedBy(actor: string, limit: number, offset: number) {
    return this.db
      .select({
        userId: users.id,
        username: users.username,
        displayName: users.displayName,
        blockedAt: friendships.updatedAt,
      })
      .from(friendships)
      .innerJoin(users, eq(users.id, friendships.addresseeId))
      .where(and(eq(friendships.blockedById, actor), eq(friendships.status, 'blocked')))
      .orderBy(desc(friendships.updatedAt), desc(friendships.id))
      .offset(offset)
      .limit(limit + 1)
  }

  async blockedPeerIds(actor: string) {
    const rows = await this.db
      .select({ a: friendships.requesterId, b: friendships.addresseeId })
      .from(friendships)
      .where(
        and(
          eq(friendships.status, 'blocked'),
          or(eq(friendships.requesterId, actor), eq(friendships.addresseeId, actor)),
        ),
      )
    return new Set(rows.map((row) => (row.a === actor ? row.b : row.a)))
  }

  /** Accept a friend request */
  async accept(id: string, userId: string, requesterId: string) {
    return this.db.transaction(async (tx) => {
      await requireActivePair(tx, requesterId, userId)
      const result = await tx
        .update(friendships)
        .set({ status: 'accepted', updatedAt: new Date() })
        .where(
          and(
            eq(friendships.id, id),
            eq(friendships.status, 'pending'),
            eq(friendships.addresseeId, userId),
            eq(friendships.requesterId, requesterId),
          ),
        )
        .returning()
      return result[0] ?? null
    })
  }

  /** Get all accepted friends for a user */
  async getFriends(userId: string) {
    return this.db
      .select()
      .from(friendships)
      .where(
        and(
          eq(friendships.status, 'accepted'),
          or(eq(friendships.requesterId, userId), eq(friendships.addresseeId, userId)),
        ),
      )
  }

  /** Get pending requests received by a user */
  async getPendingReceived(userId: string) {
    return this.db
      .select()
      .from(friendships)
      .where(and(eq(friendships.addresseeId, userId), eq(friendships.status, 'pending')))
  }

  /** Scoped delete by userId and friendship id */
  async deleteByUserIdAndId(userId: string, id: string, status: 'pending' | 'accepted') {
    const deleted = await this.db
      .delete(friendships)
      .where(
        and(
          eq(friendships.id, id),
          eq(friendships.status, status),
          status === 'pending'
            ? eq(friendships.addresseeId, userId)
            : or(eq(friendships.requesterId, userId), eq(friendships.addresseeId, userId)),
        ),
      )
      .returning({ id: friendships.id })
    if (!deleted.length)
      throw Object.assign(new Error('Relationship changed'), {
        status: 409,
        code: 'RELATIONSHIP_CHANGED',
      })
  }

  /** Get pending requests sent by a user */
  async getPendingSent(userId: string) {
    return this.db
      .select()
      .from(friendships)
      .where(and(eq(friendships.requesterId, userId), eq(friendships.status, 'pending')))
  }

  async findById(id: string) {
    const result = await this.db.select().from(friendships).where(eq(friendships.id, id)).limit(1)
    return result[0] ?? null
  }
}
