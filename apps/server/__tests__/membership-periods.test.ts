import { describe, expect, it } from 'vitest'
import {
  endOfTerm,
  expirationReason,
  purchaseAmount,
  type Plan,
  type Subscription,
} from '../src/modules/membership/periods'
import { validatePosting } from '../src/modules/billing/services/points.service'
describe('Membership pricing and authorization', () => {
  const now = new Date('2026-06-01T22:35:00Z')
  const subscription = {
    amount: 90,
    autoRenew: true,
    method: 'wallet',
    expiresAt: now,
  } as Subscription
  const plan = { available: true, priceCoins: 90, pricePoints: 200, periodDays: 30 } as Plan
  it('uses whole UTC days across time-zone and month boundaries', () => {
    expect(endOfTerm(now, plan).toISOString()).toBe('2026-07-01T22:35:00.000Z')
  })
  it('never renews against a changed price or delayed billing backlog', () => {
    expect(expirationReason(subscription, plan, false, false, now)).toBeNull()
    expect(expirationReason(subscription, { ...plan, priceCoins: 91 }, false, false, now)).toBe(
      'price_changed',
    )
    expect(
      expirationReason(subscription, plan, false, false, new Date(now.getTime() + 86400000)),
    ).toBe('renewal_window_elapsed')
    expect(expirationReason(subscription, plan, true, false, now)).toBe('account_restricted')
    expect(expirationReason(subscription, plan, false, true, now)).toBe('permanent_membership')
  })
  it('requires an exact quote in the chosen unit', () => {
    expect(purchaseAmount(plan, { method: 'points', autoRenew: false, expectedAmount: 200 })).toBe(
      200,
    )
    expect(() =>
      purchaseAmount(plan, { method: 'wallet', autoRenew: false, expectedAmount: 200 }),
    ).toThrow('MEMBERSHIP_QUOTE_CHANGED')
    expect(() =>
      purchaseAmount(plan, { method: 'points', autoRenew: true, expectedAmount: 200 }),
    ).toThrow('POINTS_RENEWAL_UNAVAILABLE')
  })
  it('rejects invalid point amounts and reversed postings', () => {
    for (const delta of [NaN, 0, 1.1, 100000001, -1])
      expect(() => validatePosting({ kind: 'earn', delta })).toThrow()
    expect(() => validatePosting({ kind: 'redeem', delta: 100 })).toThrow()
    expect(() => validatePosting({ kind: 'redeem', delta: -100 })).not.toThrow()
  })
})
