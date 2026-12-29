import { Hono } from 'hono'
import type { AppContainer } from '../../../bootstrap/services'
import { logger } from '../../../infrastructure/logger'
import { STRIPE_WEBHOOK_SECRET, stripe } from '../../../infrastructure/stripe'

/**
 * Stripe Webhook Handler.
 * This endpoint does NOT use authMiddleware — authentication is via
 * Stripe signature verification instead.
 */
export function createStripeWebhookHandler(container: AppContainer) {
  const h = new Hono()

  h.post('/', async (c) => {
    if (!stripe || !STRIPE_WEBHOOK_SECRET) {
      logger.error('[Stripe Webhook] Payment service unavailable — missing payment credentials')
      return c.json({ ok: false, error: 'Payment service unavailable' }, 503)
    }

    const signature = c.req.header('stripe-signature')
    if (!signature) {
      logger.warn('[Stripe Webhook] Missing stripe-signature header')
      return c.json({ ok: false, error: 'Missing Stripe signature' }, 400)
    }

    // Get raw body for signature verification
    const rawBody = await c.req.text()

    let event: ReturnType<typeof stripe.webhooks.constructEvent> extends infer T ? T : never
    try {
      event = stripe.webhooks.constructEvent(rawBody, signature, STRIPE_WEBHOOK_SECRET)
    } catch {
      logger.warn('[Stripe Webhook] Signature verification failed')
      return c.json({ ok: false, error: 'Invalid signature' }, 400)
    }

    // Process the event
    try {
      const rechargeService = container.resolve('rechargeService')
      await rechargeService.handleWebhookEvent(
        event as unknown as {
          id?: string
          type: string
          data: { object: Record<string, unknown> }
        },
      )
    } catch (err) {
      logger.error(
        { code: (err as { code?: string }).code },
        '[Stripe Webhook] Error processing event',
      )
      // Return 500 so Stripe retries the webhook delivery automatically
      return c.json({ ok: false, error: 'Processing error, will retry' }, 500)
    }

    return c.json({ received: true })
  })

  return h
}
