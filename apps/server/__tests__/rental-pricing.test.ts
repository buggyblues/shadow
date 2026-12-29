import { describe, expect, it } from 'vitest'
import { quoteRental, tokenQuote } from '../src/modules/agents/services/rental-pricing'
import {
  createListingSchema,
  signContractSchema,
  updateListingSchema,
} from '../src/modules/agents/validation/rental.schema'

const listing = {
  id: 'listing',
  botId: 'agent',
  ownerId: 'owner',
  title: 'Example',
  guidelines: 'Team use',
  baseDailyRate: 21,
  depositAmount: 40,
  messageFee: 10,
  tokenFeePassthrough: true,
  skills: [],
  description: null,
  availableUntil: null,
  deviceInfo: { cpu: 'not in this offer' },
} as Parameters<typeof quoteRental>[0]

describe('Rental offer terms', () => {
  it('binds consumption and price to the parties without tying acceptance to view counters', () => {
    const quote = quoteRental(listing, 'tenant', 48)
    expect(quote).toMatchObject({
      dueNow: 63,
      firstDayFee: 2,
      tokenPricePerThousand: 1,
      offer: { baseDailyRate: 21, messageFee: 10 },
    })
    expect(quote.offer).not.toHaveProperty('deviceInfo')
    expect(quoteRental({ ...listing, viewCount: 5 }, 'tenant', 48)).toEqual(quote)
    for (const change of [
      { messageFee: 20 },
      { tokenFeePassthrough: false },
      { botId: 'other' },
      { guidelines: 'other' },
    ]) {
      expect(quoteRental({ ...listing, ...change }, 'tenant', 48).quoteId).not.toBe(quote.quoteId)
    }
    expect(quoteRental(listing, 'someone', 48).quoteId).not.toBe(quote.quoteId)
    expect(quoteRental(listing, 'tenant', 49).quoteId).not.toBe(quote.quoteId)
  })
  it('shows only the applicable tariff and rejects invalid duration or deposit', () => {
    expect(
      quoteRental({ ...listing, tokenFeePassthrough: false }, 'tenant', 12).tokenPricePerThousand,
    ).toBe(0)
    expect(() =>
      quoteRental({ ...listing, availableUntil: new Date(Date.now() + 3600000) }, 'tenant', 12),
    ).toThrow('RENTAL_DURATION_UNAVAILABLE')
    expect(() => quoteRental(listing, 'owner', 1)).toThrow('RENTAL_OWN_LISTING')
    expect(() => quoteRental(listing, 'tenant', NaN)).toThrow('RENTAL_INVALID_DURATION')
    expect(() => quoteRental({ ...listing, depositAmount: -1 }, 'tenant', 12)).toThrow(
      'RENTAL_PRICE_INVALID',
    )
  })
  it('rounds tokens and the fee once per approval', () => {
    expect(tokenQuote(0, 500)).toEqual({ tokenCost: 0, platformFee: 0, totalCost: 0 })
    expect(tokenQuote(999, 500)).toEqual({ tokenCost: 1, platformFee: 1, totalCost: 2 })
    expect(tokenQuote(20000, 500).totalCost).toBe(21)
    expect(tokenQuote(20001, 500).totalCost).toBe(23)
  })
})

it('accepts only explicit daily rates, zoned dates and signed terms', () => {
  const fields = { title: 'example', baseDailyRate: 9, messageFee: 0 }
  expect(createListingSchema.parse(fields)).toMatchObject(fields)
  for (const old of [
    'pricePerHour',
    'hourlyRate',
    'monthlyRate',
    'dailyRate',
    'pricingVersion',
    'isListed',
    'currency',
  ]) {
    expect(createListingSchema.safeParse({ ...fields, [old]: 1 }).success).toBe(false)
    expect(updateListingSchema.safeParse({ messageFee: 10, [old]: 1 }).success).toBe(false)
  }
  expect(updateListingSchema.parse({ messageFee: 1 })).toEqual({ messageFee: 1 })
  expect(createListingSchema.safeParse({ title: 'example' }).success).toBe(false)
  expect(updateListingSchema.safeParse({ availableUntil: '2026-12-20T02:10' }).success).toBe(false)
  expect(
    updateListingSchema.parse({ availableUntil: '2026-12-20T02:10:00+08:00' }).availableUntil,
  ).toBe('2026-12-20T02:10:00+08:00')
  const sign = {
    listingId: '30757c2f-41b2-4cf7-af27-b344afb4a60d',
    agreedToTerms: true,
    durationHours: 2,
    quoteId: 'b'.repeat(64),
    idempotencyKey: 'rental-123',
  }
  expect(signContractSchema.parse(sign)).toEqual(sign)
  for (const key of Object.keys(sign))
    expect(signContractSchema.safeParse({ ...sign, [key]: undefined }).success).toBe(false)
  for (const bad of [
    { hours: 2 },
    { agreedToTerms: false },
    { quoteId: 'anything' },
    { durationHours: null },
  ])
    expect(signContractSchema.safeParse({ ...sign, ...bad }).success).toBe(false)
  for (const bad of [0, -1, 1.1, 8761, Number.NaN])
    expect(() => quoteRental(listing, 'tenant', bad)).toThrow()
  for (const price of [-1, Number.NaN, 2147483647])
    expect(() => quoteRental({ ...listing, baseDailyRate: price }, 'tenant', 3)).toThrow()
})
