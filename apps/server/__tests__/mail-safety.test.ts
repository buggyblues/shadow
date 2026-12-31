import { expect, it } from 'vitest'
import { safeRequestPath } from '../src/middleware/logger.middleware'
import { retryDelayMs } from '../src/modules/billing/services/receipts.service'

it('removes query values and one-time route proofs from access logs', () => {
  expect(safeRequestPath('/api/media/signed/file-token?download=true')).toBe(
    '/api/media/signed/[redacted]',
  )
  expect(safeRequestPath('/api/auth/federation/launch/handoff')).toBe(
    '/api/auth/federation/launch/[redacted]',
  )
  expect(safeRequestPath('/api/auth/callback/google?code=once')).not.toContain('once')
  expect(safeRequestPath('/api/orders?token=private')).toBe('/api/orders')
})
it('bounds receipt retry delays', () => {
  expect(retryDelayMs(1)).toBe(60000)
  expect(retryDelayMs(3)).toBe(240000)
  expect(retryDelayMs(100)).toBe(3600000)
})
