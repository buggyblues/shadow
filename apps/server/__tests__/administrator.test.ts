import { describe, expect, it } from 'vitest'
import { firstOperatorCredentials } from '../src/bootstrap/administrator'

describe('Initial operator configuration', () => {
  const settings = {
    ADMIN_EMAIL: ' FIRST@Example.invalid ',
    ADMIN_PASSWORD: 'sample-only-12345678',
  }
  it('requires an explicit password and applies account rules', () => {
    expect(firstOperatorCredentials({ ADMIN_EMAIL: settings.ADMIN_EMAIL })).toBeUndefined()
    expect(firstOperatorCredentials(settings)).toMatchObject({
      email: 'first@example.invalid',
      username: 'admin',
    })
    expect(firstOperatorCredentials({ ...settings, ADMIN_USERNAME: 'first-user' })?.username).toBe(
      'first-user',
    )
  })
  it.each([
    { ADMIN_EMAIL: '' },
    { ADMIN_EMAIL: 'bad' },
    { ADMIN_USERNAME: 'bad name' },
    { ADMIN_PASSWORD: 'short' },
    { ADMIN_PASSWORD: '中'.repeat(25) },
  ])('rejects unusable credentials without reflecting inputs', (config) => {
    expect(() => firstOperatorCredentials({ ...settings, ...config })).toThrow(
      /^Invalid initial administrator settings$/,
    )
  })
})
