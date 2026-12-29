import { and, eq, inArray, like, lt } from 'drizzle-orm'
import type { DatabaseTransaction } from '../../db'
import { paymentOrders, paymentReversals, riskCases } from '../../db/schema'
import { apiError } from '../../lib/api-error'
import type { ProviderEvent } from './payment-events'
import type { LedgerService } from './services/ledger.service'

type Order = typeof paymentOrders.$inferSelect
type Reversal = typeof paymentReversals.$inferSelect

export const reversalEvents = new Set([
  'refund.created',
  'refund.updated',
  'refund.failed',
  'charge.refund.updated',
  'charge.dispute.created',
  'charge.dispute.updated',
  'charge.dispute.closed',
])

function providerState(kind: Reversal['kind'], event: ProviderEvent): Reversal['state'] {
  const status = event.data.object.status
  if (kind === 'refund') {
    if (event.type === 'refund.failed' && status !== 'failed')
      throw apiError('REFUND_STATUS_MISMATCH', 409)
    if (status === 'succeeded' || status === 'failed' || status === 'canceled') return status
    if (status === 'pending' || status === 'requires_action') return 'pending'
  } else {
    if (status === 'lost' || status === 'won') return status
    if (status === 'warning_closed' || status === 'prevented') return 'won'
    if (
      event.type !== 'charge.dispute.closed' &&
      ((event.type === 'charge.dispute.created' && status === undefined) ||
        [
          'needs_response',
          'under_review',
          'warning_needs_response',
          'warning_under_review',
          'appeal_needs_response',
        ].includes(String(status)))
    )
      return 'open'
  }
  throw apiError('REVERSAL_STATUS_UNRECOGNIZED', 409)
}

// Stripe retries with new event IDs as well as the same ID. Final outcomes
// outrank older snapshots. A bank can still reject a previously issued refund.
function transition(before: Reversal, state: Reversal['state']) {
  if (before.state === state) return true
  if (before.kind === 'refund') {
    if (before.state === 'pending') return true
    return before.state === 'succeeded' && state === 'failed'
  }
  if (before.state === 'open') return true
  if (state === 'open') return false
  throw apiError('DISPUTE_OUTCOME_CONFLICT', 409)
}

export async function recordReversal(tx: DatabaseTransaction, order: Order, event: ProviderEvent) {
  const obj = event.data.object
  const providerId = obj.id
  const kind = event.type.startsWith('charge.dispute.') ? 'dispute' : 'refund'
  const state = providerState(kind, event)
  const total = order.localCurrencyAmount ?? order.usdAmount
  const currency = (order.localCurrency ?? 'usd').toLowerCase()
  // Older dispute-created envelopes did not include an amount. Reserve
  // provisionally, but never post a permanent debit from that estimate.
  const estimated =
    kind === 'dispute' && state === 'open' && obj.amount === undefined && obj.currency === undefined
  const amount = estimated ? total : obj.amount
  if (
    typeof providerId !== 'string' ||
    !providerId ||
    providerId.length > 255 ||
    typeof amount !== 'number' ||
    !Number.isSafeInteger(amount) ||
    amount <= 0 ||
    amount > total ||
    (!estimated && obj.currency !== currency)
  )
    throw apiError('PAYMENT_REVERSAL_MISMATCH', 409)
  const requestId = (obj.metadata as Record<string, string> | undefined)?.shadowRefundRequestId
  if (kind === 'refund' && requestId) {
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(requestId))
      throw apiError('PAYMENT_REVERSAL_MISMATCH', 409)
    const [request] = await tx
      .select()
      .from(paymentReversals)
      .where(eq(paymentReversals.id, requestId))
    if (
      request?.kind !== 'refund' ||
      request.paymentOrderId !== order.id ||
      request.amount !== amount ||
      request.currency !== currency ||
      (request.providerId !== 'request:' + requestId && request.providerId !== providerId)
    )
      throw apiError('PAYMENT_REVERSAL_MISMATCH', 409)
    if (request.providerId === 'request:' + requestId) {
      // Either the webhook or the API response can arrive first. Late proof
      // after manual reconciliation is authoritative even if the hold expired.
      await tx
        .update(paymentReversals)
        .set({ providerId, state, updatedAt: new Date() })
        .where(eq(paymentReversals.id, requestId))
      return true
    }
  }
  const [existing] = await tx
    .select()
    .from(paymentReversals)
    .where(eq(paymentReversals.providerId, providerId))
  if (existing) {
    if (
      existing.paymentOrderId !== order.id ||
      existing.kind !== kind ||
      existing.currency !== currency ||
      (!estimated && !existing.estimated && existing.amount !== amount)
    )
      throw apiError('PAYMENT_REVERSAL_CONFLICT', 409)
    if (
      !transition(existing, state) ||
      estimated ||
      (!existing.estimated && existing.state === state)
    )
      return false
    await tx
      .update(paymentReversals)
      .set({ state, amount, estimated, updatedAt: new Date() })
      .where(eq(paymentReversals.id, existing.id))
  } else {
    await tx
      .insert(paymentReversals)
      .values({ paymentOrderId: order.id, providerId, kind, state, amount, currency, estimated })
  }
  return true
}

export function reversalTotals(
  order: Pick<Order, 'localCurrencyAmount' | 'usdAmount' | 'shrimpCoinAmount'>,
  rows: Pick<Reversal, 'state' | 'amount'>[],
) {
  const total = order.localCurrencyAmount ?? order.usdAmount
  if (total <= 0 || order.shrimpCoinAmount <= 0) throw apiError('PAYMENT_AMOUNT_INVALID', 409)
  function coins(minor: number) {
    return Number((BigInt(Math.min(total, minor)) * BigInt(order.shrimpCoinAmount)) / BigInt(total))
  }
  let refundedAmount = 0,
    chargebackAmount = 0,
    provisional = 0
  let disputed = false
  for (const row of rows) {
    if (row.state === 'succeeded') refundedAmount += row.amount
    if (row.state === 'lost') chargebackAmount += row.amount
    if (row.state === 'open') disputed = true
    if (row.state === 'open' || row.state === 'pending') provisional += row.amount
  }
  if (refundedAmount > total || chargebackAmount > total)
    throw apiError('PAYMENT_REVERSAL_EXCEEDS_ORDER', 409)
  const confirmed = refundedAmount + chargebackAmount
  return {
    refundedAmount,
    chargebackAmount,
    disputed,
    target: coins(confirmed),
    exposure: coins(confirmed + provisional),
  }
}

async function updateRisk(
  tx: DatabaseTransaction,
  order: Order,
  kind: 'payment_dispute' | 'chargeback',
  open: boolean,
  metadata: Record<string, unknown>,
) {
  const active = and(
    eq(riskCases.resourceType, 'payment_order'),
    eq(riskCases.resourceId, order.id),
    eq(riskCases.kind, kind),
    inArray(riskCases.status, ['open', 'reviewing']),
  )
  const [existing] = await tx.select({ id: riskCases.id }).from(riskCases).where(active).limit(1)
  if (existing)
    await tx
      .update(riskCases)
      .set({ ...(!open ? { status: 'resolved' as const } : {}), metadata, updatedAt: new Date() })
      .where(active)
  else if (open)
    await tx.insert(riskCases).values({
      userId: order.userId,
      resourceType: 'payment_order',
      resourceId: order.id,
      kind,
      severity: 'high',
      metadata,
    })
}

// Call while holding the order lock, after recording all new provider states.
export async function refreshReversals(
  ledger: LedgerService,
  tx: DatabaseTransaction,
  order: Order,
) {
  const rows = await tx
    .select()
    .from(paymentReversals)
    .where(eq(paymentReversals.paymentOrderId, order.id))
  if (!rows.length) return order
  const { refundedAmount, chargebackAmount, disputed, target, exposure } = reversalTotals(
    order,
    rows,
  )
  const paid = Boolean(order.paidAt) || order.status === 'succeeded'
  const holdings = paid
    ? await ledger.rebalancePayment(tx, order, target, exposure)
    : { heldCoins: 0, reversedCoins: 0, unrecoveredCoins: 0 }
  const [updated] = await tx
    .update(paymentOrders)
    .set({
      refundedAmount,
      chargebackAmount,
      ...holdings,
      status: disputed
        ? 'disputed'
        : paid
          ? 'succeeded'
          : order.cancelledAt
            ? 'cancelled'
            : order.failedAt
              ? 'failed'
              : 'pending',
      updatedAt: new Date(),
    })
    .where(eq(paymentOrders.id, order.id))
    .returning()
  if (!updated) throw apiError('PAYMENT_ORDER_NOT_READY', 503)
  await updateRisk(tx, order, 'payment_dispute', disputed, {
    stripePaymentIntentId: order.stripePaymentIntentId,
    disputeIds: rows.filter((row) => row.kind === 'dispute').map((row) => row.providerId),
  })
  await updateRisk(tx, order, 'chargeback', holdings.unrecoveredCoins > 0, {
    ...holdings,
    refundedAmount,
    chargebackAmount,
  })
  return updated
}

// Only release unacknowledged dispatches after a full provider read, with a
// safety margin beyond the last permitted dispatch. Confirmed pending refunds
// have a provider ID and can only be released by the provider.
export async function releaseMissingRequests(
  tx: DatabaseTransaction,
  order: Order,
  snapshotStarted: Date,
) {
  return tx
    .update(paymentReversals)
    .set({ state: 'canceled', updatedAt: new Date() })
    .where(
      and(
        eq(paymentReversals.paymentOrderId, order.id),
        eq(paymentReversals.kind, 'refund'),
        eq(paymentReversals.state, 'pending'),
        like(paymentReversals.providerId, 'request:%'),
        lt(paymentReversals.createdAt, new Date(snapshotStarted.getTime() - 24 * 60 * 60 * 1000)),
      ),
    )
    .returning({ id: paymentReversals.id })
}
