import { expect, it } from 'vitest'
import { parseComputeHost } from '../src/modules/compute/services/compute-capacity'

it('bounds shared capacity by Docker and honors general and legacy operator budgets', () => {
  expect(
    parseComputeHost('a 6 4294967296', {
      SHADOW_HARNESS_CPU: '4',
      SHADOW_HOST_CPU: '3',
      SHADOW_HOST_DISK_MIB: '512',
    }),
  ).toEqual({ daemon: 'a', cpu: 3, memoryMiB: 4096, diskMiB: 512 })
  expect(parseComputeHost('b 6 4294967296', { SHADOW_HARNESS_CPU: '4' }).cpu).toBe(4)
  expect(() => parseComputeHost('a 1 4294967296', { SHADOW_HOST_CPU: '2' })).toThrow()
  for (const raw of ['', 'x 0 123', '1 2', 'x 1 -1', 'x 2 4294967296 y'])
    expect(() => parseComputeHost(raw, {})).toThrow()
})
