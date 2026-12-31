import { paymentFields } from '../data/recharge.dao'
import { dispatchRefund, type RefundRequest } from '../payment-refund'
import { and, desc, eq, gt, or, sql } from 'drizzle-orm'
import type { Database, DatabaseTransaction } from '../../../db'
import { paymentOrders, paymentReversals, paymentRecoveryEntries } from '../../../db/schema'
import { apiError } from '../../../lib/api-error'
import { type Actor, sessionActor } from '../../../security/actor'
import { lockEconomyAccount } from '../../../security/economy-account'
import { applyPayment } from '../payment-events'
import { paymentSnapshot } from '../payment-provider'
import { recordReversal, refreshReversals, releaseMissingRequests } from '../payment-reversals'
import type { EconomyAuditService } from './economy-audit.service'
import type { EconomyIdempotencyService } from './economy-idempotency.service'
import type { LedgerService } from './ledger.service'

async function detail(tx: DatabaseTransaction, orderId: string, userId?: string) {
  const [order] = await tx
    .select(paymentFields)
    .from(paymentOrders)
    .where(
      and(eq(paymentOrders.id, orderId), userId ? eq(paymentOrders.userId, userId) : undefined),
    )
  if (!order) throw apiError('PAYMENT_ORDER_NOT_FOUND', 404)
  const reversals = await tx
    .select({
      id: paymentReversals.id,
      kind: paymentReversals.kind,
      state: paymentReversals.state,
      amount: paymentReversals.amount,
      currency: paymentReversals.currency,
      estimated: paymentReversals.estimated,
      awaitingProvider: sql<boolean>`${paymentReversals.providerId} like 'request:%' AND ${paymentReversals.state}='pending'`,
      updatedAt: paymentReversals.updatedAt,
    })
    .from(paymentReversals)
    .where(eq(paymentReversals.paymentOrderId, orderId))
    .orderBy(desc(paymentReversals.createdAt), desc(paymentReversals.id))
  const entries = await tx
    .select()
    .from(paymentRecoveryEntries)
    .where(eq(paymentRecoveryEntries.paymentOrderId, orderId))
    .orderBy(desc(paymentRecoveryEntries.createdAt), desc(paymentRecoveryEntries.id))
  return { order, reversals, entries }
}

export class PaymentOperationsService {
  constructor(
    private deps: {
      db: Database
      ledgerService: LedgerService
      economyAuditService: EconomyAuditService
      economyIdempotencyService: EconomyIdempotencyService
    },
  ) {}

  async read(orderId: string, userId?: string) {
    return this.deps.db.transaction((tx) => detail(tx, orderId, userId), {
      isolationLevel: 'repeatable read',
      accessMode: 'read only',
    })
  }

  async list(filters: { userId?: string; attentionOnly: boolean; limit: number; offset: number }) {
    const { userId, attentionOnly, limit, offset } = filters
    const rows = await this.deps.db
      .select(paymentFields)
      .from(paymentOrders)
      .where(
        and(
          userId ? eq(paymentOrders.userId, userId) : undefined,
          attentionOnly
            ? or(gt(paymentOrders.heldCoins, 0), eq(paymentOrders.status, 'disputed'))
            : undefined,
        ),
      )
      .orderBy(desc(paymentOrders.updatedAt), desc(paymentOrders.id))
      .limit(limit + 1)
      .offset(offset)
    return { items: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null }
  }

  async refund(actor: Actor, orderId: string, input: RefundRequest) {
    await dispatchRefund(this.deps, actor, orderId, input)
    return this.read(orderId)
  }

  async reconcile(
    actor: Actor,
    orderId: string,
    input: { reason: string; idempotencyKey: string },
  ) {
    const actorUserId = sessionActor(actor).userId
    const [target] = await this.deps.db
      .select({ pi: paymentOrders.stripePaymentIntentId, userId: paymentOrders.userId })
      .from(paymentOrders)
      .where(eq(paymentOrders.id, orderId))
    if (!target?.pi) throw apiError('PAYMENT_ORDER_NOT_FOUND', 404)
    if (actorUserId === target.userId) throw apiError('SELF_ADJUSTMENT_DENIED', 403)
    const snapshotStarted = new Date()
    const events = await paymentSnapshot(target.pi)
    const { reason, idempotencyKey: key } = input
    const action = 'recharge.reconcile'
    return this.deps.db.transaction(async (tx) => {
      await lockEconomyAccount(tx, target.userId, actor)
      await this.deps.economyIdempotencyService.once(
        tx,
        {
          actorUserId,
          action,
          key,
          request: { orderId, reason },
        },
        async () => {
          const [order] = await tx
            .select()
            .from(paymentOrders)
            .where(eq(paymentOrders.id, orderId))
            .for('update')
          if (!order || order.stripePaymentIntentId !== target.pi || order.userId !== target.userId)
            throw apiError('RECHARGE_PAYMENT_MISMATCH', 409)
          // Materialize the whole provider snapshot before moving coins. When a
          // success callback was lost, applyPayment credits and reverses together.
          for (const event of events) {
            if (!event.type.startsWith('payment_intent.')) await recordReversal(tx, order, event)
          }
          const intent = events.find((event) => event.type.startsWith('payment_intent.'))
          if (order.paidAt && intent?.type !== 'payment_intent.succeeded')
            throw apiError('RECHARGE_PAYMENT_MISMATCH', 409)
          if (intent) await applyPayment(this.deps, tx, intent)
          const released = await releaseMissingRequests(tx, order, snapshotStarted)
          const [current] = await tx
            .select()
            .from(paymentOrders)
            .where(eq(paymentOrders.id, orderId))
          if (!current) throw apiError('PAYMENT_ORDER_NOT_FOUND', 404)
          const updated = await refreshReversals(this.deps.ledgerService, tx, current)
          await this.deps.economyAuditService.record(
            {
              actor,
              action,
              idempotencyKey: key,
              resource: { kind: 'payment_order', id: orderId },
              scope: { kind: 'wallet', id: target.userId },
              result: 'succeeded',
              metadata: {
                reason,
                released,
                heldCoins: updated.heldCoins,
                reversedCoins: updated.reversedCoins,
                unrecoveredCoins: updated.unrecoveredCoins,
              },
            },
            tx,
          )
          return orderId
        },
      )
      return detail(tx, orderId)
    })
  }
}
