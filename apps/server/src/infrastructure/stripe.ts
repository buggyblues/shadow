import Stripe from 'stripe'

const apiKey = process.env.STRIPE_SECRET_KEY?.trim()
const mode = /^(?:sk|rk)_(live|test)_[a-zA-Z0-9]+$/.exec(apiKey ?? '')?.[1]

/** The public endpoint must never echo arbitrary deployment secrets. */
export function stripePublishableKey(key: string | undefined, expectedMode = mode) {
  const candidate = key?.trim() ?? ''
  const match = /^pk_(live|test)_[a-zA-Z0-9]+$/.exec(candidate)
  return match && match[1] === expectedMode ? candidate : ''
}

if (!apiKey) {
  console.warn('⚠️ STRIPE_SECRET_KEY not set — Stripe payments will be unavailable')
}

export const stripe = apiKey
  ? new Stripe(apiKey, { apiVersion: '2026-03-25.dahlia' })
  : (null as unknown as Stripe)

export const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET?.trim() ?? ''

if (process.env.NODE_ENV === 'production' && apiKey && !STRIPE_WEBHOOK_SECRET) {
  throw new Error('STRIPE_WEBHOOK_SECRET must be set in production when Stripe is enabled')
}

/**
 * Recharge tier definitions.
 * Exchange rate: 1 USD = 100 shrimp coins.
 */
export const RECHARGE_TIERS = {
  '1000': { shrimpCoins: 1000, usdCents: 1000, label: 'Starter' },
  '3000': { shrimpCoins: 3000, usdCents: 2999, label: 'Best Value' },
  '5000': { shrimpCoins: 5000, usdCents: 4999, label: 'Premium' },
} as const

export type RechargeTierKey = keyof typeof RECHARGE_TIERS

/** Min/max for custom amount (in shrimp coins) */
export const CUSTOM_AMOUNT_MIN = 100 // $1.00
export const CUSTOM_AMOUNT_MAX = 10_000_000 // effectively no upper limit, but sane cap

/**
 * Convert shrimp coins to USD cents for custom amounts.
 * Rate: 100 shrimp coins = $1.00 = 100 cents
 */
export function shrimpCoinsToUsdCents(coins: number): number {
  return coins // 1:1 mapping: 100 coins = 100 cents = $1
}
