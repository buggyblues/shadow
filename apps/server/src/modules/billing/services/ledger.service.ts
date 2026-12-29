import { and, eq, sql } from 'drizzle-orm'
import type { WalletDao } from '../data/wallet.dao'
import { apiError } from '../../../lib/api-error'
import type { Database, DatabaseTransaction } from '../../../db'
import {
  type paymentOrders,
  paymentRecoveryEntries,
  rentalMessageHolds,
  wallets,
  walletTransactions,
  walletUsageAccruals,
} from '../../../db/schema'

const DEFAULT_WALLET_MICROS_PER_COIN = 1_000_000

type DbLike = Database | DatabaseTransaction

export type LedgerCreditType = 'topup' | 'refund' | 'reward' | 'adjustment' | 'settlement'
export type LedgerDebitType = 'purchase' | 'adjustment'

function walletMicrosPerCoin() {
  const value = Number.parseInt(process.env.SHADOWOB_WALLET_MICROS_PER_COIN ?? '', 10)
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_WALLET_MICROS_PER_COIN
}

function normalizePositiveInteger(value: number) {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.round(value)
}

function assertPositiveAmount(amount: number) {
  if (!Number.isSafeInteger(amount) || amount > 2147483647 || amount <= 0) {
    throw Object.assign(new Error('Ledger amount must be a positive integer'), { status: 400 })
  }
}

export class LedgerService {
  constructor(
    private deps: {
      walletDao: WalletDao
      db: Database
    },
  ) {}

  async getWallet(userId: string) {
    return this.deps.walletDao.getOrCreate(userId)
  }

  // Caller holds the rental contract FOR UPDATE. Adjust only this
  // reservation, preserving disputes, payment refunds and other contracts.
  async reserveRentalMessages(
    tx: DatabaseTransaction,
    tenantId: string,
    contractId: string,
    target: number,
    settlement?: { expected: number; allowUnreserved: boolean },
  ) {
    if (target !== 0) assertPositiveAmount(target)
    const [prior] = await tx
      .select()
      .from(rentalMessageHolds)
      .where(eq(rentalMessageHolds.contractId, contractId))
      .for('update')
    if (target === 0) {
      // Before migration 0180 a pending usage counter could exist without a
      // reservation. Never let that exception bypass a current restriction.
      if (
        !settlement ||
        (prior
          ? prior.amount !== settlement.expected
          : settlement.expected > 0 && !settlement.allowUnreserved)
      )
        throw apiError('RENTAL_HOLD_MISMATCH', 409)
      if (!prior) return
    }
    const wallet = await this.deps.walletDao.getOrCreate(tenantId, tx)
    if (prior && (prior.walletId !== wallet.id || (target > 0 && target < prior.amount)))
      throw apiError('RENTAL_HOLD_MISMATCH', 409)
    const delta = target - (prior?.amount ?? 0)
    if (!delta) return
    const [updated] = await tx
      .update(wallets)
      .set({ frozenAmount: sql`${wallets.frozenAmount}+${delta}`, updatedAt: new Date() })
      .where(
        and(
          eq(wallets.id, wallet.id),
          sql`${wallets.frozenAmount} >= ${prior?.amount ?? 0}`,
          delta > 0 ? sql`${wallets.balance}::bigint-${wallets.frozenAmount}>=${delta}` : undefined,
        ),
      )
      .returning({ id: wallets.id })
    if (!updated)
      throw delta > 0
        ? apiError('WALLET_INSUFFICIENT_BALANCE', 402)
        : apiError('RENTAL_HOLD_MISMATCH', 409)
    if (!target)
      await tx.delete(rentalMessageHolds).where(eq(rentalMessageHolds.contractId, contractId))
    else if (prior)
      await tx
        .update(rentalMessageHolds)
        .set({ amount: target, updatedAt: new Date() })
        .where(eq(rentalMessageHolds.contractId, contractId))
    else
      await tx
        .insert(rentalMessageHolds)
        .values({ contractId, walletId: wallet.id, amount: target })
  }

  async credit(
    input: {
      userId: string
      amount: number
      type: LedgerCreditType
      referenceId?: string | null
      referenceType?: string | null
      note?: string
    },
    db: DbLike = this.deps.db,
  ): Promise<number> {
    assertPositiveAmount(input.amount)
    if (db === this.deps.db) return this.deps.db.transaction((tx) => this.credit(input, tx))
    const wallet = await this.deps.walletDao.getOrCreate(input.userId, db)
    const rows = await db
      .update(wallets)
      .set({ balance: sql`${wallets.balance} + ${input.amount}`, updatedAt: new Date() })
      .where(
        and(
          eq(wallets.id, wallet.id),
          sql`${wallets.balance}::bigint + ${input.amount} <= 2147483647`,
        ),
      )
      .returning({ balance: wallets.balance })
    if (!rows[0]) throw apiError('WALLET_BALANCE_LIMIT', 409)
    const balanceAfter = rows[0].balance

    await db.insert(walletTransactions).values({
      walletId: wallet.id,
      type: input.type,
      amount: input.amount,
      balanceAfter,
      referenceId: input.referenceId ?? undefined,
      referenceType: input.referenceType ?? undefined,
      note: input.note,
    })

    return balanceAfter
  }

  async debit(
    input: {
      userId: string
      amount: number
      type?: LedgerDebitType
      referenceId?: string | null
      referenceType?: string | null
      note?: string
    },
    db: DbLike = this.deps.db,
  ): Promise<number> {
    assertPositiveAmount(input.amount)
    if (db === this.deps.db) return this.deps.db.transaction((tx) => this.debit(input, tx))
    const wallet = await this.deps.walletDao.getOrCreate(input.userId, db)
    const updated = await db
      .update(wallets)
      .set({ balance: sql`${wallets.balance} - ${input.amount}`, updatedAt: new Date() })
      .where(
        and(
          eq(wallets.id, wallet.id),
          sql`${wallets.balance}::bigint - ${wallets.frozenAmount} >= ${input.amount}`,
        ),
      )
      .returning({ balance: wallets.balance })

    if (updated.length === 0) {
      throw Object.assign(new Error('Insufficient balance'), {
        status: 402,
        code: 'WALLET_INSUFFICIENT_BALANCE',
        requiredAmount: input.amount,
        balance: Math.max(0, wallet.balance - wallet.frozenAmount),
        shortfall: Math.max(input.amount - Math.max(0, wallet.balance - wallet.frozenAmount), 0),
        nextAction: 'earn_or_recharge',
      })
    }

    const balanceAfter = updated[0]!.balance
    await db.insert(walletTransactions).values({
      walletId: wallet.id,
      type: input.type ?? 'purchase',
      amount: -input.amount,
      balanceAfter,
      referenceId: input.referenceId ?? undefined,
      referenceType: input.referenceType ?? undefined,
      note: input.note,
    })

    return balanceAfter
  }

  // The payment row is locked by the caller. Recompute from all final and
  // provisional provider outcomes to avoid rounding drift or double debits.
  async rebalancePayment(
    tx: DatabaseTransaction,
    order: Pick<
      typeof paymentOrders.$inferSelect,
      'id' | 'userId' | 'orderNo' | 'shrimpCoinAmount' | 'reversedCoins' | 'heldCoins'
    >,
    target: number,
    exposure: number,
  ) {
    if (
      !Number.isSafeInteger(target) ||
      !Number.isSafeInteger(exposure) ||
      target < 0 ||
      exposure < target ||
      exposure > order.shrimpCoinAmount
    )
      throw apiError('INVALID_PAYMENT_RECOVERY', 409)
    const [wallet] = await tx
      .select()
      .from(wallets)
      .where(eq(wallets.userId, order.userId))
      .for('update')
    if (!wallet || wallet.frozenAmount < order.heldCoins)
      throw apiError('WALLET_HOLD_MISMATCH', 409)
    const otherHolds = wallet.frozenAmount - order.heldCoins
    // A reversal can consume at most the original credit. Other pending
    // payments retain their holds. Missing funds stay explicitly outstanding.
    const debit = Math.min(target - order.reversedCoins, Math.max(0, wallet.balance - otherHolds))
    const reversedCoins = order.reversedCoins + debit
    const heldCoins = exposure - reversedCoins
    const balance = wallet.balance - debit
    if (balance > 2147483647 || otherHolds + heldCoins > 2147483647)
      throw apiError('WALLET_BALANCE_LIMIT', 409)
    if (debit || order.heldCoins !== heldCoins) {
      await tx
        .update(wallets)
        .set({ balance, frozenAmount: otherHolds + heldCoins, updatedAt: new Date() })
        .where(eq(wallets.id, wallet.id))
      if (debit) {
        const [entry] = await tx
          .insert(paymentRecoveryEntries)
          .values({ paymentOrderId: order.id, delta: -debit })
          .returning()
        if (!entry) throw apiError('PAYMENT_RECOVERY_FAILED', 500)
        await tx.insert(walletTransactions).values({
          walletId: wallet.id,
          type: 'adjustment',
          amount: -debit,
          balanceAfter: balance,
          referenceType: 'payment_recovery',
          referenceId: entry.id,
          note: (debit > 0 ? '充值冲回 ' : '恢复充值 ') + order.orderNo,
        })
      }
    }
    return { reversedCoins, heldCoins, unrecoveredCoins: target - reversedCoins }
  }

  async settleReservedMicros(
    userId: string,
    amountMicros: number,
    reservedAmount: number,
    source: string,
    referenceId: string,
    referenceType: string,
    note: string,
  ) {
    const wallet = await this.deps.walletDao.getOrCreate(userId)
    const micros = normalizePositiveInteger(amountMicros)
    const reserved = normalizePositiveInteger(reservedAmount)
    const microsPerCoin = walletMicrosPerCoin()

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await this.deps.db.transaction(async (tx) => {
          await tx
            .insert(walletUsageAccruals)
            .values({ walletId: wallet.id, source, accruedMicros: 0 })
            .onConflictDoNothing()

          const accrualRows = await tx
            .select()
            .from(walletUsageAccruals)
            .where(
              and(
                eq(walletUsageAccruals.walletId, wallet.id),
                eq(walletUsageAccruals.source, source),
              ),
            )
            .limit(1)
          const accrual = accrualRows[0]
          if (!accrual) {
            throw Object.assign(new Error('Wallet usage accrual unavailable'), {
              code: 'WALLET_ACCRUAL_UNAVAILABLE',
            })
          }

          const totalMicros = accrual.accruedMicros + micros
          const chargedAmount = Math.floor(totalMicros / microsPerCoin)
          const pendingMicros = totalMicros % microsPerCoin
          const delta = chargedAmount - reserved

          const walletRows = await tx
            .select({ balance: wallets.balance, frozenAmount: wallets.frozenAmount })
            .from(wallets)
            .where(eq(wallets.id, wallet.id))
            .limit(1)
          const currentBalance = walletRows[0]?.balance ?? wallet.balance
          const available = Math.max(
            0,
            currentBalance - (walletRows[0]?.frozenAmount ?? wallet.frozenAmount),
          )
          let balanceAfter = currentBalance

          if (delta > 0) {
            const updated = await tx
              .update(wallets)
              .set({ balance: sql`${wallets.balance} - ${delta}`, updatedAt: new Date() })
              .where(
                and(
                  eq(wallets.id, wallet.id),
                  sql`${wallets.balance}::bigint - ${wallets.frozenAmount} >= ${delta}`,
                ),
              )
              .returning({ balance: wallets.balance })

            if (updated.length === 0) {
              throw Object.assign(new Error('Insufficient balance'), {
                status: 402,
                code: 'WALLET_INSUFFICIENT_BALANCE',
                requiredAmount: delta,
                balance: available,
                shortfall: Math.max(delta - available, 0),
                nextAction: 'earn_or_recharge',
              })
            }

            balanceAfter = updated[0]!.balance
            await tx.insert(walletTransactions).values({
              walletId: wallet.id,
              type: 'purchase',
              amount: -delta,
              balanceAfter,
              referenceId,
              referenceType,
              note,
            })
          } else if (delta < 0) {
            const refund = Math.abs(delta)
            const refundRows = await tx
              .update(wallets)
              .set({ balance: sql`${wallets.balance} + ${refund}`, updatedAt: new Date() })
              .where(
                and(
                  eq(wallets.id, wallet.id),
                  sql`${wallets.balance}::bigint + ${refund} <= 2147483647`,
                ),
              )
              .returning({ balance: wallets.balance })
            if (!refundRows[0]) throw apiError('WALLET_BALANCE_LIMIT', 409)
            balanceAfter = refundRows[0].balance
            await tx.insert(walletTransactions).values({
              walletId: wallet.id,
              type: 'refund',
              amount: refund,
              balanceAfter,
              referenceId,
              referenceType,
              note: `${note} adjustment`,
            })
          }

          const accrualUpdated = await tx
            .update(walletUsageAccruals)
            .set({ accruedMicros: pendingMicros, updatedAt: new Date() })
            .where(
              and(
                eq(walletUsageAccruals.id, accrual.id),
                eq(walletUsageAccruals.accruedMicros, accrual.accruedMicros),
              ),
            )
            .returning({ accruedMicros: walletUsageAccruals.accruedMicros })

          if (accrualUpdated.length === 0) {
            throw Object.assign(new Error('Wallet usage accrual changed concurrently'), {
              code: 'WALLET_ACCRUAL_CONFLICT',
            })
          }

          return { chargedAmount, pendingMicros, balanceAfter }
        })
      } catch (err) {
        if ((err as { code?: string }).code === 'WALLET_ACCRUAL_CONFLICT' && attempt < 2) {
          continue
        }
        throw err
      }
    }

    throw Object.assign(new Error('Wallet usage accrual changed concurrently'), {
      code: 'WALLET_ACCRUAL_CONFLICT',
    })
  }
}
