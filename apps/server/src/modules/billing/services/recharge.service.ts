import { applyPayment, receivePaymentEvent, type ProviderEvent } from '../payment-events'
import { createHash } from 'node:crypto'
import { apiError } from '../../../lib/api-error'
import type { RechargeDao } from '../data/recharge.dao'
import type { Database } from '../../../db'
import { paymentOrders } from '../../../db/schema'
import {
  CUSTOM_AMOUNT_MAX,
  CUSTOM_AMOUNT_MIN,
  RECHARGE_TIERS,
  type RechargeTierKey,
  shrimpCoinsToUsdCents,
  stripe,
  STRIPE_WEBHOOK_SECRET,
  stripePublishableKey,
} from '../../../infrastructure/stripe'
import { type Actor, actorFromUserId } from '../../../security/actor'
import type { EconomyAuditService } from './economy-audit.service'
import type { EconomyIdempotencyService } from './economy-idempotency.service'
import type { EconomyPolicyService } from './economy-policy.service'
import type { LedgerService } from './ledger.service'

function supportedStripeCurrencies() {
  return new Set(
    (process.env.SUPPORTED_STRIPE_CURRENCIES ?? 'usd')
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  )
}

function hashPayload(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export class RechargeService {
  constructor(
    private deps: {
      rechargeDao: RechargeDao
      db: Database
      ledgerService: LedgerService
      economyPolicyService: EconomyPolicyService
      economyAuditService: EconomyAuditService
      economyIdempotencyService: EconomyIdempotencyService
    },
  ) {}

  /** Get recharge configuration (tiers, limits) for the client. */
  getConfig() {
    const publicKey = stripePublishableKey(process.env.STRIPE_PUBLISHABLE_KEY)
    return {
      tiers: Object.entries(RECHARGE_TIERS).map(([key, tier]) => ({
        key,
        shrimpCoins: tier.shrimpCoins,
        usdCents: tier.usdCents,
        label: tier.label,
      })),
      customAmountMin: CUSTOM_AMOUNT_MIN,
      customAmountMax: CUSTOM_AMOUNT_MAX,
      exchangeRate: 100, // 100 shrimp coins per $1
      stripePublishableKey: publicKey,
      available: Boolean(
        stripe && publicKey && STRIPE_WEBHOOK_SECRET && supportedStripeCurrencies().has('usd'),
      ),
    }
  }

  /**
   * Create a Stripe PaymentIntent and a local payment_order record.
   * Returns the clientSecret for the frontend Stripe Element.
   */
  async createPaymentIntent(
    userId: string,
    tier: RechargeTierKey | 'custom',
    customAmount?: number,
    currency = 'usd',
    actor: Actor = actorFromUserId(userId),
    idempotencyKey?: string,
  ) {
    if (!this.getConfig().available) throw apiError('PAYMENT_SERVICE_UNAVAILABLE', 503)

    await this.deps.economyPolicyService.authorize({
      actor,
      action: 'recharge.create',
      resource: { kind: 'payment_order' },
      scope: { kind: 'wallet', id: userId },
      dataClass: 'financial',
      targetUserId: userId,
    })

    if (!idempotencyKey) {
      throw Object.assign(new Error('idempotencyKey is required'), {
        status: 400,
        code: 'IDEMPOTENCY_KEY_REQUIRED',
      })
    }

    const normalizedCurrency = currency.toLowerCase()
    // Tiers are denominated in USD cents. Additional currency codes alone
    // cannot define an FX quote or the currency's minor-unit precision.
    if (normalizedCurrency !== 'usd' || !supportedStripeCurrencies().has(normalizedCurrency)) {
      throw Object.assign(new Error('Unsupported payment currency'), {
        status: 400,
        code: 'UNSUPPORTED_PAYMENT_CURRENCY',
      })
    }

    // Determine amounts
    let shrimpCoins: number
    let usdCents: number

    if (tier === 'custom') {
      if (
        !customAmount ||
        !Number.isSafeInteger(customAmount) ||
        customAmount < CUSTOM_AMOUNT_MIN ||
        customAmount > CUSTOM_AMOUNT_MAX
      ) {
        throw Object.assign(
          new Error(
            `Custom amount must be between ${CUSTOM_AMOUNT_MIN} and ${CUSTOM_AMOUNT_MAX} shrimp coins`,
          ),
          { status: 400 },
        )
      }
      shrimpCoins = customAmount
      usdCents = shrimpCoinsToUsdCents(customAmount)
    } else {
      const tierConfig = RECHARGE_TIERS[tier]
      if (!tierConfig) {
        throw Object.assign(new Error('Invalid recharge tier'), { status: 400 })
      }
      shrimpCoins = tierConfig.shrimpCoins
      usdCents = tierConfig.usdCents
    }

    if (usdCents < 100) {
      throw Object.assign(new Error('Minimum payment amount is $1.00'), { status: 400 })
    }

    const orderNo = 'RC-' + hashPayload([userId, idempotencyKey]).slice(0, 28)
    const { cached, lease } = await this.deps.economyIdempotencyService.claimExternal<{
      currency?: string
      paymentIntentId: string
      orderNo: string
      amount: { shrimpCoins: number; usdCents: number }
    }>({
      actorUserId: userId,
      digest: hashPayload([tier, shrimpCoins, usdCents, normalizedCurrency]),
      key: idempotencyKey,
      action: 'recharge.create-intent',
    })

    if (cached) {
      if (
        cached.amount.shrimpCoins !== shrimpCoins ||
        cached.amount.usdCents !== usdCents ||
        (cached.currency ?? 'usd') !== normalizedCurrency
      )
        throw apiError('IDEMPOTENCY_KEY_CONFLICT', 409)
      const intent = await stripe.paymentIntents.retrieve(cached.paymentIntentId).catch(() => {
        throw apiError('PAYMENT_PROVIDER_UNAVAILABLE', 502)
      })
      if (intent.id !== cached.paymentIntentId || !intent.client_secret)
        throw apiError('PAYMENT_INTENT_UNAVAILABLE', 503)
      return {
        clientSecret: intent.client_secret,
        paymentIntentId: cached.paymentIntentId,
        orderNo: cached.orderNo,
        amount: cached.amount,
      }
    }

    try {
      // Create Stripe PaymentIntent
      const paymentIntent = await stripe.paymentIntents.create(
        {
          amount: usdCents,
          currency: normalizedCurrency,
          automatic_payment_methods: { enabled: true },
          metadata: {
            userId,
            orderNo,
            shrimpCoins: String(shrimpCoins),
          },
        },
        { idempotencyKey: `recharge-${userId}-${idempotencyKey}` },
      )

      if (!paymentIntent.client_secret) throw apiError('PAYMENT_INTENT_UNAVAILABLE', 503)
      const secret = paymentIntent.client_secret
      return await this.deps.db.transaction(async (tx) => {
        const [order] = await tx
          .insert(paymentOrders)
          .values({
            userId,
            orderNo,
            shrimpCoinAmount: shrimpCoins,
            usdAmount: usdCents,
            stripePaymentIntentId: paymentIntent.id,
            localCurrency: normalizedCurrency,
            localCurrencyAmount: usdCents,
          })
          .returning()
        if (!order) throw apiError('PAYMENT_ORDER_NOT_READY', 503)

        await this.deps.economyAuditService.record(
          {
            actor,
            action: 'recharge.create-intent',
            resource: { kind: 'payment_order', id: order.id },
            scope: { kind: 'wallet', id: userId },
            idempotencyKey,
            request: { tier, customAmount, currency: normalizedCurrency },
            result: 'succeeded',
            metadata: { stripePaymentIntentId: paymentIntent.id, shrimpCoins, usdCents },
          },
          tx,
        )

        const response = {
          paymentIntentId: paymentIntent.id,
          orderNo: order.orderNo,
          amount: {
            shrimpCoins,
            usdCents,
          },
        }

        await this.deps.economyIdempotencyService.complete(
          {
            actorUserId: userId,
            lease,
            key: idempotencyKey,
            action: 'recharge.create-intent',
            referenceId: order.id,
            response: { ...response, currency: normalizedCurrency },
          },
          tx,
        )

        return { ...response, clientSecret: secret }
      })
    } catch (err) {
      const errorCode = (err as { code?: string }).code ?? 'RECHARGE_CREATE_INTENT_FAILED'
      await this.deps.economyIdempotencyService.fail({
        lease,
        actorUserId: userId,
        key: idempotencyKey,
        action: 'recharge.create-intent',
        error: errorCode,
      })
      await this.deps.economyAuditService.record({
        actor,
        action: 'recharge.create-intent',
        resource: { kind: 'payment_order' },
        scope: { kind: 'wallet', id: userId },
        idempotencyKey,
        request: { tier, customAmount, currency: normalizedCurrency },
        result: 'failed',
        errorCode,
      })
      if ((err as { status?: number }).status) throw err
      throw apiError('PAYMENT_PROVIDER_UNAVAILABLE', 502)
    }
  }

  async handleWebhookEvent(event: ProviderEvent) {
    return receivePaymentEvent(this.deps, event)
  }

  /** Get a user's recharge history. */
  async getHistory(userId: string, limit = 20, offset = 0) {
    const [items, total] = await Promise.all([
      this.deps.rechargeDao.getHistory(userId, limit, offset),
      this.deps.rechargeDao.countByUserId(userId),
    ])
    const next = offset + items.length
    return {
      items,
      total,
      limit,
      offset,
      nextOffset: items.length > 0 && next < total ? next : null,
    }
  }

  /** Confirm payment status after 3D Secure or async flow. */
  async confirmPayment(userId: string, paymentIntentId: string) {
    const owned = async () => {
      const order = await this.deps.rechargeDao.findOwnedIntent(userId, paymentIntentId)
      if (!order) throw apiError('PAYMENT_ORDER_NOT_FOUND', 404)
      return order
    }
    const order = await owned()
    // A webhook may have committed before a client acknowledgement was received.
    // Replaying the receipt must work even when the payment provider is unavailable.
    if (order.paidAt || order.status === 'succeeded' || order.status === 'cancelled') return order
    if (!stripe) throw apiError('PAYMENT_SERVICE_UNAVAILABLE', 503)

    // Fetch latest status from Stripe
    const pi = await stripe.paymentIntents.retrieve(paymentIntentId).catch(() => {
      throw apiError('PAYMENT_PROVIDER_UNAVAILABLE', 502)
    })
    if (pi.id !== paymentIntentId) throw apiError('RECHARGE_PAYMENT_MISMATCH', 409)

    if (pi.status === 'succeeded') {
      // Trigger the same flow as webhook
      await this.deps.db.transaction((tx) =>
        applyPayment(this.deps, tx, {
          type: 'payment_intent.succeeded',
          data: { object: { ...pi } },
        }),
      )
    }

    return owned()
  }
}
