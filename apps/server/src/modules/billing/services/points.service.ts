import { randomUUID } from 'node:crypto'
import { and, desc, eq, sql } from 'drizzle-orm'
import type { Database, DatabaseTransaction } from '../../../db'
import { rewardPointAccounts, rewardPointEntries } from '../../../db/schema'
import { apiError } from '../../../lib/api-error'
import type { Actor } from '../../../security/actor'
import { sessionActor } from '../../../security/actor'
import { lockEconomyAccount } from '../../../security/economy-account'
import type { EconomyAuditService } from './economy-audit.service'
import type { EconomyIdempotencyService } from './economy-idempotency.service'

type Posting = Pick<
  typeof rewardPointEntries.$inferInsert,
  'userId' | 'kind' | 'delta' | 'referenceId'
>

export function validatePosting({ delta, kind }: Pick<Posting, 'delta' | 'kind'>) {
  if (
    !Number.isSafeInteger(delta) ||
    delta === 0 ||
    Math.abs(delta) > 100000000 ||
    (kind === 'redeem' && delta > 0) ||
    ((kind === 'earn' || kind === 'refund') && delta < 0)
  ) {
    throw apiError('INVALID_POINTS_AMOUNT', 400)
  }
}

export class PointsService {
  constructor(
    private deps: {
      db: Database
      economyAuditService: EconomyAuditService
      economyIdempotencyService: EconomyIdempotencyService
    },
  ) {}

  async history(userId: string, limit: number, offset: number) {
    return this.deps.db.transaction(
      async (tx) => {
        const [account] = await tx
          .select()
          .from(rewardPointAccounts)
          .where(eq(rewardPointAccounts.userId, userId))
        const rows = await tx
          .select()
          .from(rewardPointEntries)
          .where(eq(rewardPointEntries.userId, userId))
          .orderBy(desc(rewardPointEntries.createdAt), desc(rewardPointEntries.id))
          .limit(limit + 1)
          .offset(offset)
        return {
          balance: account?.balance ?? 0,
          items: rows.slice(0, limit),
          nextOffset: rows.length > limit ? offset + limit : null,
        }
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    )
  }

  async post(tx: DatabaseTransaction, posting: Posting) {
    validatePosting(posting)
    const { userId, delta } = posting
    await tx.insert(rewardPointAccounts).values({ userId }).onConflictDoNothing()
    const [account] = await tx
      .update(rewardPointAccounts)
      .set({ balance: sql`${rewardPointAccounts.balance} + ${delta}`, updatedAt: new Date() })
      .where(
        and(
          eq(rewardPointAccounts.userId, userId),
          sql`${rewardPointAccounts.balance}::bigint + ${delta} BETWEEN 0 AND 2147483647`,
        ),
      )
      .returning()
    if (!account)
      throw apiError(
        delta < 0 ? 'POINTS_INSUFFICIENT' : 'POINTS_BALANCE_LIMIT',
        delta < 0 ? 402 : 409,
      )
    const [entry] = await tx
      .insert(rewardPointEntries)
      .values({ ...posting, balanceAfter: account.balance })
      .returning()
    if (!entry) throw apiError('POINTS_POST_FAILED', 500)
    return entry
  }

  async adjust(
    actor: Actor,
    request: { userId: string; delta: number; reason: string; idempotencyKey: string },
  ) {
    const { userId, delta, reason, idempotencyKey: key } = request
    const actorUserId = sessionActor(actor).userId
    if (userId === actorUserId) throw apiError('SELF_ADJUSTMENT_DENIED', 403)
    return this.deps.db.transaction(async (tx) => {
      const account = await lockEconomyAccount(tx, userId, actor)
      const action = 'points.adjust'
      const id = await this.deps.economyIdempotencyService.once(
        tx,
        { actorUserId, action, key, request },
        async () => {
          if (account.economy !== 'normal' || !!account.suspendedAt)
            throw apiError('ECONOMY_USER_RESTRICTED', 403)
          const entry = await this.post(tx, {
            userId,
            delta,
            kind: 'adjustment',
            referenceId: randomUUID(),
          })
          await this.deps.economyAuditService.record(
            {
              actor,
              action,
              resource: { kind: 'point_entry', id: entry.id },
              scope: { kind: 'user', id: userId },
              result: 'succeeded',
              idempotencyKey: key,
              metadata: { delta, reason },
            },
            tx,
          )
          return entry.id
        },
      )
      const [entry] = await tx
        .select()
        .from(rewardPointEntries)
        .where(and(eq(rewardPointEntries.id, id), eq(rewardPointEntries.userId, userId)))
      if (!entry) throw apiError('POINTS_ENTRY_NOT_FOUND', 404)
      return entry
    })
  }
}
