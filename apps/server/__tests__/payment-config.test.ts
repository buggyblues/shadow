import { describe, expect, it } from 'vitest'
import { stripePublishableKey } from '../src/infrastructure/stripe'

describe('Stripe public configuration', () => {
  it.each(['live', 'test'])('only forwards a matching %s publishable key', (mode) => {
    const key = 'pk_' + mode + '_example123'
    expect(stripePublishableKey(' ' + key + ' ', mode)).toBe(key)
    expect(stripePublishableKey(key, mode === 'live' ? 'test' : 'live')).toBe('')
    for (const value of [
      undefined,
      key + '\nsk_test_wrongfield',
      'whsec_123',
      'sk_' + mode + '_abc',
      'rk_' + mode + '_abc',
      'pk_' + mode + '_',
    ])
      expect(stripePublishableKey(value, mode)).toBe('')
  })
})
