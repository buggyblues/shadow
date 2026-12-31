import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import { wallets, walletTransactions, paymentOrders, rentalMessageHolds } from '../../../db/schema'
import { apiError } from '../../../lib/api-error'
import { type Actor, sessionActor } from '../../../security/actor'
import { lockEconomyAccount } from '../../../security/economy-account'
import type { EconomyAuditService } from './economy-audit.service'
import type { EconomyIdempotencyService } from './economy-idempotency.service'
import type { LedgerService } from './ledger.service'

export class WalletOperationsService {
  constructor(
    private deps: {
      db: Database
      ledgerService: LedgerService
      economyAuditService: EconomyAuditService
      economyIdempotencyService: EconomyIdempotencyService
    },
  ) {}

  async audit(userId: string) {
    return this.deps.db.transaction(
      async (tx) => {
        const [wallet] = await tx.select().from(wallets).where(eq(wallets.userId, userId))
        if (!wallet) throw apiError('WALLET_NOT_FOUND', 404)
        const [totals] = await tx
          .select({
            ledgerBalance: sql<number>`coalesce(sum(${walletTransactions.amount}),0)`.mapWith(
              Number,
            ),
            entryCount: sql<number>`count(*)`.mapWith(Number),
          })
          .from(walletTransactions)
          .where(eq(walletTransactions.walletId, wallet.id))
        const [holds] = await tx
          .select({
            held: sql<number>`coalesce(sum(${paymentOrders.heldCoins}),0)`.mapWith(Number),
            due: sql<number>`coalesce(sum(${paymentOrders.unrecoveredCoins}),0)`.mapWith(Number),
          })
          .from(paymentOrders)
          .where(eq(paymentOrders.userId, userId))
        const [rentals] = await tx
          .select({
            amount: sql<number>`coalesce(sum(${rentalMessageHolds.amount}),0)`.mapWith(Number),
          })
          .from(rentalMessageHolds)
          .where(eq(rentalMessageHolds.walletId, wallet.id))
        const rentalHolds = rentals?.amount ?? 0
        const paymentHolds = holds?.held ?? 0
        const ledgerBalance = totals?.ledgerBalance ?? 0
        return {
          userId,
          balance: wallet.balance,
          frozenAmount: wallet.frozenAmount,
          available: Math.max(0, wallet.balance - wallet.frozenAmount),
          ledgerBalance,
          entryCount: totals?.entryCount ?? 0,
          paymentHolds,
          rentalHolds,
          unrecoveredCoins: holds?.due ?? 0,
          balanceDifference: wallet.balance - ledgerBalance,
          unattributedHolds: wallet.frozenAmount - paymentHolds - rentalHolds,
        }
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    )
  }

  async adjust(
    actor: Actor,
    input: { userId: string; delta: number; reason: string; idempotencyKey: string },
  ) {
    const { userId, delta, reason, idempotencyKey: key } = input
    const actorUserId = sessionActor(actor).userId
    if (actorUserId === userId) throw apiError('SELF_ADJUSTMENT_DENIED', 403)
    if (!Number.isSafeInteger(delta) || !delta || Math.abs(delta) > 1000000)
      throw apiError('INVALID_ADJUSTMENT', 400)
    const action = 'wallet.adjust'
    return this.deps.db.transaction(async (tx) => {
      const user = await lockEconomyAccount(tx, userId, actor)
      const referenceId = await this.deps.economyIdempotencyService.once(
        tx,
        { actorUserId, action, key, request: input },
        async () => {
          if (user.economy !== 'normal') throw apiError('ECONOMY_USER_RESTRICTED', 403)
          const referenceId = randomUUID()
          const posting = {
            userId,
            amount: Math.abs(delta),
            type: 'adjustment' as const,
            referenceType: 'wallet_adjustment',
            referenceId,
            note: '运营调账',
          }
          if (delta > 0) await this.deps.ledgerService.credit(posting, tx)
          else await this.deps.ledgerService.debit(posting, tx)
          await this.deps.economyAuditService.record(
            {
              actor,
              action,
              idempotencyKey: key,
              resource: { kind: 'wallet_adjustment', id: referenceId },
              scope: { kind: 'wallet', id: userId },
              result: 'succeeded',
              metadata: { reason, delta },
            },
            tx,
          )
          return referenceId
        },
      )
      const [row] = await tx
        .select({ entry: walletTransactions })
        .from(walletTransactions)
        .innerJoin(wallets, eq(wallets.id, walletTransactions.walletId))
        .where(
          and(
            eq(wallets.userId, userId),
            eq(walletTransactions.referenceType, 'wallet_adjustment'),
            eq(walletTransactions.referenceId, referenceId),
          ),
        )
      if (!row) throw apiError('WALLET_ENTRY_NOT_FOUND', 404)
      return row.entry
    })
  }
}
