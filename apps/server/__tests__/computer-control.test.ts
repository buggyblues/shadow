import { expect, it } from 'vitest'
import { placement } from '../src/modules/compute/services/computer-control.service'

it('distinguishes expired leases from initial capacity waits and respects drain', () => {
  expect(placement('stopped', false, 1)).toBe('stopped')
  expect(placement('draining', true, 1)).toBe('draining')
  expect(placement('running', null, 0)).toBe('unavailable')
  expect(placement('running', null, 1)).toBe('queued')
  expect(placement('running', true, 0)).toBe('assigned')
  expect(placement('running', false, 1)).toBe('recovering')
})
