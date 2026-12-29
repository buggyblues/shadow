import { and, asc, desc, eq, inArray, lte, sql } from 'drizzle-orm'
import type { Database, DatabaseTransaction } from '../../../db'
import { settlementAccounts, settlementLines, users } from '../../../db/schema'
import { apiError } from '../../../lib/api-error'
import { requireEconomyActivity } from '../../../security/economy-account'
import type { LedgerService } from './ledger.service'
import { awaitingCompletion, requireOrderProof, reviewUnsettledOrders } from './order-proof'

type DbLike = Database | Parameters<Parameters<Database['transaction']>[0]>[0]
type SettlementLine = typeof settlementLines.$inferSelect

function settlementDelayDays() {
  const value = Number.parseInt(process.env.SHADOWOB_COMMERCE_SETTLEMENT_DELAY_DAYS ?? '', 10)
  return Number.isFinite(value) && value > 0 ? value : 0
}

function platformFeeBps() {
  const value = Number.parseInt(process.env.SHADOWOB_COMMERCE_PLATFORM_FEE_BPS ?? '', 10)
  return Number.isFinite(value) && value > 0 ? Math.min(value, 10_000) : 0
}

export function settlementFee(amount: number) {
  return Math.floor((amount * platformFeeBps()) / 10_000)
}

function addDays(days: number) {
  return days > 0 ? new Date(Date.now() + days * 86_400_000) : new Date()
}

export class SettlementService {
  constructor(private deps: { db: Database; ledgerService: LedgerService }) {}

  private async adjustAccount(
    db: DbLike,
    userId: string,
    delta: { pending?: number; available?: number; held?: number },
  ) {
    await db
      .update(settlementAccounts)
      .set({
        pendingBalance:
          delta.pending != null
            ? sql`${settlementAccounts.pendingBalance} + ${delta.pending}`
            : sql`${settlementAccounts.pendingBalance}`,
        availableBalance:
          delta.available != null
            ? sql`${settlementAccounts.availableBalance} + ${delta.available}`
            : sql`${settlementAccounts.availableBalance}`,
        heldBalance:
          delta.held != null
            ? sql`${settlementAccounts.heldBalance} + ${delta.held}`
            : sql`${settlementAccounts.heldBalance}`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(settlementAccounts.ownerKind, 'user'),
          eq(settlementAccounts.ownerId, userId),
          eq(settlementAccounts.currencyCode, 'shrimp_coin'),
        ),
      )
  }

  async createLine(
    input: {
      sellerUserId: string
      shopId?: string | null
      sourceType: 'order' | 'tip' | 'gift' | 'adjustment'
      sourceId: string
      grossAmount: number
      platformFee?: number
      status?: 'pending' | 'available' | 'held'
      deferUntilCompletion?: boolean
    },
    db: DbLike = this.deps.db,
  ): Promise<SettlementLine> {
    if (!Number.isSafeInteger(input.grossAmount) || input.grossAmount <= 0) {
      throw apiError('SETTLEMENT_AMOUNT_INVALID', 400)
    }
    if (db === this.deps.db) return this.deps.db.transaction((tx) => this.createLine(input, tx))
    const fee = input.platformFee ?? settlementFee(input.grossAmount)
    if (!Number.isSafeInteger(fee) || fee < 0 || fee > input.grossAmount)
      throw apiError('SETTLEMENT_FEE_INVALID', 400)
    const net = Math.max(input.grossAmount - fee, 0)
    const delayDays = settlementDelayDays()
    if (
      input.deferUntilCompletion &&
      (input.sourceType !== 'order' || !input.shopId || input.status)
    )
      throw apiError('SETTLEMENT_HOLD_INVALID', 409)
    const status = input.deferUntilCompletion
      ? 'held'
      : (input.status ?? (delayDays > 0 ? 'pending' : 'available'))
    const availableAt = status === 'pending' ? addDays(delayDays) : new Date()

    await db
      .insert(settlementAccounts)
      .values({
        ownerKind: 'user',
        ownerId: input.sellerUserId,
        currencyCode: 'shrimp_coin',
      })
      .onConflictDoNothing()

    const [line] = await db
      .insert(settlementLines)
      .values({
        sellerUserId: input.sellerUserId,
        shopId: input.shopId ?? undefined,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        grossAmount: input.grossAmount,
        platformFee: fee,
        netAmount: net,
        status,
        availableAt: status === 'held' ? null : availableAt,
        heldAmount: status === 'held' ? net : 0,
        errorCode: input.deferUntilCompletion ? awaitingCompletion : null,
      })
      .returning()
    if (!line) throw apiError('SETTLEMENT_LINE_CREATE_FAILED', 500)

    await db
      .update(settlementAccounts)
      .set({
        pendingBalance:
          status === 'pending'
            ? sql`${settlementAccounts.pendingBalance} + ${net}`
            : sql`${settlementAccounts.pendingBalance}`,
        availableBalance:
          status === 'available'
            ? sql`${settlementAccounts.availableBalance} + ${net}`
            : sql`${settlementAccounts.availableBalance}`,
        heldBalance:
          status === 'held'
            ? sql`${settlementAccounts.heldBalance} + ${net}`
            : sql`${settlementAccounts.heldBalance}`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(settlementAccounts.ownerKind, 'user'),
          eq(settlementAccounts.ownerId, input.sellerUserId),
          eq(settlementAccounts.currencyCode, 'shrimp_coin'),
        ),
      )

    return line
  }

  async summary(userId: string) {
    const [row] = await this.deps.db
      .select({
        pendingBalance: settlementAccounts.pendingBalance,
        heldBalance: settlementAccounts.heldBalance,
        availableBalance: settlementAccounts.availableBalance,
      })
      .from(settlementAccounts)
      .where(
        and(
          eq(settlementAccounts.ownerKind, 'user'),
          eq(settlementAccounts.ownerId, userId),
          eq(settlementAccounts.currencyCode, 'shrimp_coin'),
        ),
      )
    return row ?? { availableBalance: 0, pendingBalance: 0, heldBalance: 0 }
  }

  async listForUser(userId: string, limit = 50, offset = 0) {
    return this.deps.db
      .select()
      .from(settlementLines)
      .where(eq(settlementLines.sellerUserId, userId))
      .orderBy(desc(settlementLines.createdAt), desc(settlementLines.id))
      .limit(Math.min(Math.max(limit, 1), 100))
      .offset(Math.max(offset, 0))
  }

  orderReview(input: Parameters<typeof reviewUnsettledOrders>[1]) {
    return reviewUnsettledOrders(this.deps.db, input)
  }

  // The caller holds the paid order. Only its original, unambiguous checkout
  // reservation can move. A moderation hold must never be released by a sale.
  async completeOrder(
    tx: DatabaseTransaction,
    order: { id: string; shopId: string; totalAmount: number },
    refund = 0,
  ) {
    const lines = await tx
      .select()
      .from(settlementLines)
      .where(and(eq(settlementLines.sourceType, 'order'), eq(settlementLines.sourceId, order.id)))
      .limit(2)
      .for('update')
    const [line] = lines
    if (
      lines.length !== 1 ||
      !line?.sellerUserId ||
      line.shopId !== order.shopId ||
      line.grossAmount !== order.totalAmount
    )
      throw apiError('ORDER_PAYMENT_REVIEW_REQUIRED', 409)
    await requireOrderProof(tx, order.id, refund)
    const [account] = await tx
      .select({ state: users.economyStatus, suspended: users.suspendedAt })
      .from(users)
      .where(eq(users.id, line.sellerUserId))
      .for('share')
    if (!account) throw apiError('ORDER_PAYMENT_REVIEW_REQUIRED', 409)
    const delay = settlementDelayDays()
    // Buyer acknowledgement remains available while the original merchant
    // is restricted. Withdrawal still checks the account at payout.
    const pending = delay > 0 || account.state !== 'normal' || !!account.suspended
    const [released] = await tx
      .update(settlementLines)
      .set({
        status: pending ? 'pending' : 'available',
        availableAt: addDays(delay),
        heldAmount: 0,
        errorCode: null,
        updatedAt: new Date(),
      })
      .where(eq(settlementLines.id, line.id))
      .returning()
    if (!released) throw apiError('SETTLEMENT_NOT_AVAILABLE', 409)
    await this.adjustAccount(tx, line.sellerUserId, {
      held: -line.netAmount,
      pending: pending ? line.netAmount : 0,
      available: pending ? 0 : line.netAmount,
    })
    if (!pending) await this.payAvailableLine(tx, released)
  }

  async makePendingAvailableForUser(
    userId: string,
    limit = 500,
    db: DbLike = this.deps.db,
    now = new Date(),
  ): Promise<SettlementLine[]> {
    if (db === this.deps.db)
      return this.deps.db.transaction((tx) =>
        this.makePendingAvailableForUser(userId, limit, tx, now),
      )
    const lines = await db
      .select()
      .from(settlementLines)
      .where(
        and(
          eq(settlementLines.sellerUserId, userId),
          eq(settlementLines.status, 'pending'),
          lte(settlementLines.availableAt, now),
        ),
      )
      .orderBy(asc(settlementLines.id))
      .limit(Math.min(Math.max(limit, 1), 500))
      .for('update')

    const released: SettlementLine[] = []
    for (const line of lines) {
      const [updated] = await db
        .update(settlementLines)
        .set({ status: 'available', updatedAt: new Date() })
        .where(and(eq(settlementLines.id, line.id), eq(settlementLines.status, 'pending')))
        .returning()
      if (!updated || !line.sellerUserId) continue
      await this.adjustAccount(db, line.sellerUserId, {
        pending: -line.netAmount,
        available: line.netAmount,
      })
      released.push(updated)
    }
    return released
  }

  async holdLinesForSource(
    input: { sourceType: string; sourceId: string; reason?: string },
    db: DbLike = this.deps.db,
  ): Promise<SettlementLine[]> {
    if (db === this.deps.db)
      return this.deps.db.transaction((tx) => this.holdLinesForSource(input, tx))
    const lines = await db
      .select()
      .from(settlementLines)
      .where(
        and(
          eq(settlementLines.sourceType, input.sourceType),
          eq(settlementLines.sourceId, input.sourceId),
          inArray(settlementLines.status, ['pending', 'available']),
        ),
      )
      .orderBy(asc(settlementLines.id))
      .for(`update`)

    const held: SettlementLine[] = []
    for (const line of lines) {
      const [updated] = await db
        .update(settlementLines)
        .set({
          status: 'held',
          heldAmount: line.netAmount,
          errorCode: input.reason ?? 'settlement_held',
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(settlementLines.id, line.id),
            inArray(settlementLines.status, ['pending', 'available']),
          ),
        )
        .returning()
      if (!updated || !line.sellerUserId) continue
      await this.adjustAccount(db, line.sellerUserId, {
        pending: line.status === 'pending' ? -line.netAmount : 0,
        available: line.status === 'available' ? -line.netAmount : 0,
        held: line.netAmount,
      })
      held.push(updated)
    }
    return held
  }

  async reverseOrder(
    input: {
      orderId: string
      reason: string
      refundAmount: number
      shopId: string
      grossAmount: number
    },
    db: DbLike = this.deps.db,
  ): Promise<SettlementLine> {
    if (db === this.deps.db) return this.deps.db.transaction((tx) => this.reverseOrder(input, tx))
    const lines = await db
      .select()
      .from(settlementLines)
      .where(
        and(eq(settlementLines.sourceType, 'order'), eq(settlementLines.sourceId, input.orderId)),
      )
      .for('update')
    const line = lines[0]
    if (
      !Number.isSafeInteger(input.refundAmount) ||
      input.refundAmount < 1 ||
      input.refundAmount > input.grossAmount ||
      lines.length !== 1 ||
      !line?.sellerUserId ||
      line.shopId !== input.shopId ||
      line.grossAmount !== input.grossAmount ||
      line.refundAmount !== 0 ||
      line.platformFee < 0 ||
      line.netAmount < 0 ||
      line.netAmount + line.platformFee !== input.grossAmount ||
      !['pending', 'available', 'held', 'settled'].includes(line.status)
    )
      throw apiError('ORDER_PAYMENT_REVIEW_REQUIRED', 409)
    const amount = Number(
      (BigInt(line.netAmount) * BigInt(input.refundAmount)) / BigInt(input.grossAmount),
    )
    // Rounding can make a partial reversal zero without discharging the order.
    if (!amount && input.refundAmount < input.grossAmount) return line
    if (line.status === 'settled' && amount > 0) {
      try {
        await this.deps.ledgerService.debit(
          {
            userId: line.sellerUserId,
            amount,
            type: 'adjustment',
            referenceId: line.id,
            referenceType: 'settlement_reversal',
            note: input.reason,
          },
          db,
        )
      } catch (error) {
        if ((error as { status?: number }).status === 402)
          throw apiError('SETTLEMENT_REFUND_REVIEW_REQUIRED', 409)
        throw error
      }
    }
    const [updated] = await db
      .update(settlementLines)
      .set({
        status: amount === line.netAmount ? 'reversed' : line.status,
        netAmount: line.netAmount - amount,
        refundAmount: amount,
        heldAmount: line.status === 'held' ? line.netAmount - amount : 0,
        errorCode:
          line.errorCode === awaitingCompletion && amount < line.netAmount
            ? awaitingCompletion
            : input.reason,
        updatedAt: new Date(),
      })
      .where(eq(settlementLines.id, line.id))
      .returning()
    if (!updated) throw apiError('ORDER_PAYMENT_REVIEW_REQUIRED', 409)
    if (line.status !== 'settled')
      await this.adjustAccount(db, line.sellerUserId, {
        pending: line.status === 'pending' ? -amount : 0,
        available: line.status === 'available' ? -amount : 0,
        held: line.status === 'held' ? -amount : 0,
      })
    return updated
  }

  async payAvailableLine(tx: DbLike, line: SettlementLine) {
    if (line.sellerUserId) await requireEconomyActivity(tx, line.sellerUserId)
    const [claimed] = await tx
      .update(settlementLines)
      .set({ status: 'settled', settledAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(settlementLines.id, line.id),
          eq(settlementLines.status, 'available'),
          lte(settlementLines.availableAt, new Date()),
        ),
      )
      .returning()
    if (!claimed?.sellerUserId) throw apiError('SETTLEMENT_NOT_AVAILABLE', 409)
    if (claimed.netAmount > 0) {
      await this.deps.ledgerService.credit(
        {
          userId: claimed.sellerUserId,
          amount: claimed.netAmount,
          type: 'settlement',
          referenceId: claimed.id,
          referenceType: 'settlement_line',
          note: `社区经济结算 - ${claimed.sourceType}`,
        },
        tx,
      )
      await this.adjustAccount(tx, claimed.sellerUserId, { available: -claimed.netAmount })
    }
    return claimed
  }

  async settleAvailableForUser(userId: string, limit = 50) {
    return this.deps.db.transaction(async (tx) => {
      await this.makePendingAvailableForUser(userId, limit, tx)
      const lines = await tx
        .select()
        .from(settlementLines)
        .where(
          and(
            eq(settlementLines.sellerUserId, userId),
            eq(settlementLines.status, 'available'),
            lte(settlementLines.availableAt, new Date()),
          ),
        )
        .orderBy(asc(settlementLines.availableAt), asc(settlementLines.id))
        .limit(Math.min(Math.max(limit, 1), 100))
        .for('update', { skipLocked: true })

      const settled: SettlementLine[] = []
      for (const line of lines) settled.push(await this.payAvailableLine(tx, line))
      return settled
    })
  }
}
