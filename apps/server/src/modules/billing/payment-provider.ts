import { stripe } from '../../infrastructure/stripe'
import { apiError } from '../../lib/api-error'
import type { ProviderEvent } from './payment-events'

// Fetch every page before opening a transaction. An unavailable provider or
// truncated listing must not result in a partially reconciled wallet.
export async function paymentSnapshot(paymentIntentId: string) {
  if (!stripe) throw apiError('PAYMENT_SERVICE_UNAVAILABLE', 503)
  const events: ProviderEvent[] = []
  const query = { payment_intent: paymentIntentId, limit: 100 }
  try {
    const intent = await stripe.paymentIntents.retrieve(paymentIntentId)
    if (intent.id !== paymentIntentId) throw apiError('RECHARGE_PAYMENT_MISMATCH', 409)
    if (intent.status === 'succeeded' || intent.status === 'canceled') {
      events.push({ type: 'payment_intent.' + intent.status, data: { object: { ...intent } } })
    }
    for await (const refund of stripe.refunds.list(query)) {
      if (refund.payment_intent !== paymentIntentId)
        throw apiError('PAYMENT_REVERSAL_MISMATCH', 409)
      events.push({ type: 'refund.updated', data: { object: { ...refund } } })
    }
    for await (const dispute of stripe.disputes.list(query)) {
      if (dispute.payment_intent !== paymentIntentId)
        throw apiError('PAYMENT_REVERSAL_MISMATCH', 409)
      events.push({ type: 'charge.dispute.updated', data: { object: { ...dispute } } })
    }
  } catch (e) {
    if ((e as { status?: number }).status === 409) throw e
    throw apiError('PAYMENT_PROVIDER_UNAVAILABLE', 502)
  }
  return events
}
