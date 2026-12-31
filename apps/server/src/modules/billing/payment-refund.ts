import { createHash, randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import type { Database } from '../../db'
import { paymentOrders, paymentReversals, wallets } from '../../db/schema'
import { stripe, STRIPE_WEBHOOK_SECRET } from '../../infrastructure/stripe'
import { apiError } from '../../lib/api-error'
import { type Actor, sessionActor } from '../../security/actor'
import { lockEconomyAccount } from '../../security/economy-account'
import { applyPayment } from './payment-events'
import { refreshReversals } from './payment-reversals'
import type { EconomyAuditService } from './services/economy-audit.service'
import type { EconomyIdempotencyService } from './services/economy-idempotency.service'
import type { LedgerService } from './services/ledger.service'

export type RefundRequest = {
  amount: number
  expectedRefundedAmount: number
  reason: string
  idempotencyKey: string
}
type Dependencies = {
  db: Database
  ledgerService: LedgerService
  economyAuditService: EconomyAuditService
  economyIdempotencyService: EconomyIdempotencyService
}

async function reserve(deps: Dependencies, actor: Actor, orderId: string, input: RefundRequest) {
  const actorUserId = sessionActor(actor).userId
  const { amount, expectedRefundedAmount, reason, idempotencyKey: key } = input
  if (!Number.isSafeInteger(amount) || amount <= 0) throw apiError('REFUND_AMOUNT_INVALID', 400)
  const action = 'recharge.refund.reserve'
  return deps.db.transaction(async (tx) => {
    const [target] = await tx
      .select({ userId: paymentOrders.userId })
      .from(paymentOrders)
      .where(eq(paymentOrders.id, orderId))
    if (!target) throw apiError('PAYMENT_ORDER_NOT_FOUND', 404)
    const { userId } = target
    if (userId === actorUserId) throw apiError('SELF_ADJUSTMENT_DENIED', 403)
    await lockEconomyAccount(tx, userId, actor)
    const [order] = await tx
      .select()
      .from(paymentOrders)
      .where(and(eq(paymentOrders.id, orderId), eq(paymentOrders.userId, userId)))
      .for('update')
    if (!order?.stripePaymentIntentId) throw apiError('PAYMENT_ORDER_NOT_FOUND', 404)
    const requestId = await deps.economyIdempotencyService.once(
      tx,
      {
        actorUserId,
        action,
        key,
        request: { orderId, amount, expectedRefundedAmount, reason },
      },
      async () => {
        const total = order.localCurrencyAmount ?? order.usdAmount
        if (
          order.status !== 'succeeded' ||
          !order.paidAt ||
          order.chargebackAmount ||
          order.heldCoins ||
          order.refundedAmount !== expectedRefundedAmount ||
          amount > total - order.refundedAmount
        )
          throw apiError('PAYMENT_REFUND_CONFLICT', 409)
        const id = randomUUID()
        await tx.insert(paymentReversals).values({
          id,
          paymentOrderId: orderId,
          providerId: 'request:' + id,
          kind: 'refund',
          state: 'pending',
          amount,
          currency: (order.localCurrency ?? 'usd').toLowerCase(),
        })
        const updated = await refreshReversals(deps.ledgerService, tx, order)
        const [wallet] = await tx.select().from(wallets).where(eq(wallets.userId, userId))
        if (!wallet || wallet.balance < wallet.frozenAmount || !updated.heldCoins)
          throw apiError('PAYMENT_REFUND_BALANCE_SPENT', 409)
        await deps.economyAuditService.record(
          {
            actor,
            action,
            resource: { kind: 'payment_order', id: orderId },
            scope: { kind: 'wallet', id: userId },
            result: 'succeeded',
            idempotencyKey: key,
            metadata: { requestId: id, amount, heldCoins: updated.heldCoins, reason },
          },
          tx,
        )
        return id
      },
    )
    const [request] = await tx
      .select()
      .from(paymentReversals)
      .where(and(eq(paymentReversals.paymentOrderId, orderId), eq(paymentReversals.id, requestId)))
    if (!request || request.amount !== amount) throw apiError('PAYMENT_REFUND_CONFLICT', 409)
    return { request, paymentIntent: order.stripePaymentIntentId, actorUserId }
  })
}

// Do not keep a transaction or a wallet lock over a network call. A timeout
// may mean the provider accepted the refund, so never release a hold on error.
export async function dispatchRefund(
  deps: Dependencies,
  actor: Actor,
  orderId: string,
  input: RefundRequest,
) {
  if (process.env.STRIPE_OPERATOR_REFUNDS !== '1') throw apiError('OPERATOR_REFUNDS_DISABLED', 403)
  if (!stripe || !STRIPE_WEBHOOK_SECRET) throw apiError('PAYMENT_SERVICE_UNAVAILABLE', 503)
  const { request, paymentIntent, actorUserId } = await reserve(deps, actor, orderId, input)
  if (request.providerId !== 'request:' + request.id || request.state !== 'pending') return
  if (Date.now() - request.createdAt.getTime() >= 23 * 60 * 60 * 1000)
    throw apiError('PAYMENT_RECONCILIATION_REQUIRED', 409)
  const params = {
    payment_intent: paymentIntent,
    amount: request.amount,
    metadata: { shadowRefundRequestId: request.id },
  }
  const operation = { actorUserId, key: request.id, action: 'recharge.refund.dispatch' }
  const { lease, cached } = await deps.economyIdempotencyService.claimExternal({
    ...operation,
    digest: createHash('sha256').update(JSON.stringify(params)).digest('hex'),
  })
  if (cached) return
  try {
    const refund = await stripe.refunds.create(params, {
      idempotencyKey: 'shadow-refund-' + request.id,
    })
    if (
      refund.payment_intent !== paymentIntent ||
      refund.metadata?.shadowRefundRequestId !== request.id ||
      refund.amount !== request.amount ||
      refund.currency !== request.currency
    )
      throw apiError('PAYMENT_REVERSAL_MISMATCH', 409)
    await deps.db.transaction(async (tx) => {
      const applied = await applyPayment(deps, tx, {
        type: 'refund.created',
        data: { object: { ...refund } },
      })
      if (applied !== orderId) throw apiError('PAYMENT_REVERSAL_MISMATCH', 409)
      await deps.economyIdempotencyService.complete(
        { ...operation, lease, referenceId: request.id, response: { providerId: refund.id } },
        tx,
      )
    })
  } catch (e) {
    await deps.economyIdempotencyService.fail({
      ...operation,
      lease,
      error: 'REFUND_DISPATCH_UNCONFIRMED',
    })
    if ((e as { status?: number }).status === 409) throw e
    throw apiError('PAYMENT_PROVIDER_UNAVAILABLE', 502)
  }
}
