import { createHash } from 'node:crypto'
import { and, eq, inArray } from 'drizzle-orm'
import type { Database } from '../../db'
import { recordReversal, refreshReversals, reversalEvents } from './payment-reversals'
import { paymentOrders, paymentProviderEvents } from '../../db/schema'
import { apiError } from '../../lib/api-error'
import type { EconomyAuditService } from './services/economy-audit.service'
import type { LedgerService } from './services/ledger.service'

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0]
type Dependencies = {
  db: Database
  ledgerService: LedgerService
  economyAuditService: EconomyAuditService
}
export type ProviderEvent = { id?: string; type: string; data: { object: Record<string, unknown> } }
type Order = typeof paymentOrders.$inferSelect

export function verifyPayment(
  order: Pick<
    Order,
    | 'usdAmount'
    | 'localCurrencyAmount'
    | 'localCurrency'
    | 'orderNo'
    | 'userId'
    | 'shrimpCoinAmount'
    | 'stripePaymentIntentId'
  >,
  intent: Record<string, unknown>,
) {
  const metadata = intent.metadata as Record<string, string> | undefined
  if (
    intent.status !== 'succeeded' ||
    intent.id !== order.stripePaymentIntentId ||
    intent.amount_received !== (order.localCurrencyAmount ?? order.usdAmount) ||
    intent.currency !== (order.localCurrency ?? 'usd').toLowerCase() ||
    (metadata?.orderNo !== undefined && metadata.orderNo !== order.orderNo) ||
    (metadata?.userId !== undefined && metadata.userId !== order.userId) ||
    (metadata?.shrimpCoins !== undefined && metadata.shrimpCoins !== String(order.shrimpCoinAmount))
  )
    throw apiError('RECHARGE_PAYMENT_MISMATCH', 409)
}

// Both confirmation and signed webhooks serialize on the payment order. A
// successful charge and its matching credit always share a commit.
export async function applyPayment(deps: Dependencies, tx: Tx, event: ProviderEvent) {
  const obj = event.data.object
  const reversal = reversalEvents.has(event.type)
  if (
    !reversal &&
    ![
      'payment_intent.succeeded',
      'payment_intent.canceled',
      'payment_intent.payment_failed',
    ].includes(event.type)
  )
    return null
  const piId = reversal ? obj.payment_intent : obj.id
  if (typeof piId !== 'string' || !piId) return null
  const [order] = await tx
    .select()
    .from(paymentOrders)
    .where(eq(paymentOrders.stripePaymentIntentId, piId))
    .for('update')
  if (!order) {
    // A callback can arrive between creation at Stripe and the local commit.
    if ((obj.metadata as Record<string, unknown> | undefined)?.orderNo || reversal)
      throw apiError('PAYMENT_ORDER_NOT_READY', 503)
    return null
  }
  const now = new Date()
  const byId = eq(paymentOrders.id, order.id)
  let result = order
  if (reversal) {
    if (!(await recordReversal(tx, order, event))) return order.id
    result = await refreshReversals(deps.ledgerService, tx, order)
  } else if (event.type === 'payment_intent.succeeded') {
    verifyPayment(order, obj)
    if (order.paidAt || order.status === 'succeeded') return order.id
    if (order.cancelledAt || order.status === 'cancelled')
      throw apiError('PAYMENT_ALREADY_CANCELLED', 409)
    const [paid] = await tx
      .update(paymentOrders)
      .set({
        status: 'succeeded',
        paidAt: now,
        failedAt: null,
        requiresAction: false,
        updatedAt: now,
      })
      .where(byId)
      .returning()
    if (!paid) throw apiError('PAYMENT_ORDER_NOT_READY', 503)
    await deps.ledgerService.credit(
      {
        userId: order.userId,
        amount: order.shrimpCoinAmount,
        type: 'topup',
        referenceId: order.id,
        referenceType: 'payment_order',
        note: '充值 ' + order.shrimpCoinAmount + ' 虾币 (' + order.orderNo + ')',
      },
      tx,
    )
    result = await refreshReversals(deps.ledgerService, tx, paid)
  } else {
    if (order.paidAt || ['succeeded', 'disputed', 'cancelled'].includes(order.status))
      return order.id
    const cancelled = event.type === 'payment_intent.canceled'
    await tx
      .update(paymentOrders)
      .set({
        status: cancelled ? 'cancelled' : 'failed',
        cancelledAt: cancelled ? now : null,
        failedAt: cancelled ? null : now,
        updatedAt: now,
      })
      .where(byId)
  }
  await deps.economyAuditService.record(
    {
      actor: {
        kind: 'system',
        service: 'stripe-payment',
        capabilities: ['economy:recharge:write'],
      },
      action: 'recharge.' + event.type,
      resource: { kind: 'payment_order', id: order.id },
      scope: { kind: 'wallet', id: order.userId },
      result: 'succeeded',
      metadata: {
        stripePaymentIntentId: piId,
        orderNo: order.orderNo,
        objectId: obj.id,
        heldCoins: result.heldCoins,
        reversedCoins: result.reversedCoins,
        unrecoveredCoins: result.unrecoveredCoins,
      },
    },
    tx,
  )
  return order.id
}

export async function receivePaymentEvent(deps: Dependencies, event: ProviderEvent) {
  const payloadHash = createHash('sha256').update(JSON.stringify(event)).digest('hex')
  const providerEventId = event.id ?? payloadHash
  const where = and(
    eq(paymentProviderEvents.provider, 'stripe'),
    eq(paymentProviderEvents.providerEventId, providerEventId),
  )
  // Leave a durable, retryable envelope even if processing rolls back or the
  // process dies. No raw provider payload or payment secret is persisted.
  await deps.db
    .insert(paymentProviderEvents)
    .values({
      provider: 'stripe',
      providerEventId,
      eventType: event.type,
      payloadHash,
      status: 'received',
    })
    .onConflictDoNothing()
  try {
    await deps.db.transaction(async (tx) => {
      const [record] = await tx.select().from(paymentProviderEvents).where(where).for('update')
      if (!record || record.payloadHash !== payloadHash)
        throw apiError('PAYMENT_EVENT_CONFLICT', 409)
      if (record.status === 'processed' || record.status === 'ignored') return
      const paymentOrderId = await applyPayment(deps, tx, event)
      await tx
        .update(paymentProviderEvents)
        .set({
          status: paymentOrderId ? 'processed' : 'ignored',
          paymentOrderId,
          errorCode: null,
          processedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(where)
    })
  } catch (err) {
    await deps.db
      .update(paymentProviderEvents)
      .set({
        status: 'failed',
        errorCode: (err as { code?: string }).code ?? 'STRIPE_WEBHOOK_PROCESSING_FAILED',
        updatedAt: new Date(),
      })
      .where(
        and(
          where,
          eq(paymentProviderEvents.payloadHash, payloadHash),
          inArray(paymentProviderEvents.status, ['received', 'processing', 'failed']),
        ),
      )
    throw err
  }
}
