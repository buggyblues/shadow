import { afterEach, expect, it, vi } from 'vitest'
import { startAccountSchedule } from '../src/bootstrap/workers'
import type { AppContainer } from '../src/bootstrap/services'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})
it('drains a busy business scheduler without running compute jobs or overlapping ticks', async () => {
  vi.useFakeTimers()
  vi.stubEnv('SHADOW_SCHEDULER', 'inline')
  let release!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  const processDue = vi.fn(async () => {
    await blocked
    return { failed: 0 }
  })
  const processDueRenewals = vi.fn(async () => [])
  const processDeliveries = vi.fn(async () => ({ failed: 0 }))
  const expireDueGrants = vi.fn(async () => [])
  const terminateExpiredContracts = vi.fn(async () => [])
  const billActiveContracts = vi.fn(async () => [])
  const services: Record<string, unknown> = {
    db: {},
    rentalService: { terminateExpiredContracts, billActiveContracts },
    communityAssetService: { expireDueGrants },
    commerceFulfillmentService: { processDue: processDeliveries },
    receiptsService: { deliverDue: async () => ({ failed: 0 }) },
    mailboxService: { purge: async () => {} },
    subscriptionService: { processDue },
    entitlementRenewalService: { processDueRenewals },
  }
  const resolve = vi.fn((name: string) => {
    if (!services[name]) throw new Error('Unexpected service ' + name)
    return services[name]
  })
  const stop = startAccountSchedule({ resolve } as unknown as AppContainer)
  await vi.advanceTimersByTimeAsync(300000)
  expect(terminateExpiredContracts).toHaveBeenCalledTimes(2)
  expect(billActiveContracts).toHaveBeenCalledTimes(2)
  expect(processDeliveries).toHaveBeenCalledTimes(11)
  expect(expireDueGrants).toHaveBeenCalledTimes(5)
  expect(processDue).toHaveBeenCalledTimes(1)
  expect(processDueRenewals).toHaveBeenCalledTimes(1)
  let closed = false
  const stopping = stop().then(() => {
    closed = true
  })
  await vi.advanceTimersByTimeAsync(300000)
  expect(closed).toBe(false)
  expect(billActiveContracts).toHaveBeenCalledTimes(2)
  expect(processDueRenewals).toHaveBeenCalledTimes(1)
  release()
  await stopping
  expect(closed).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})
it('delegates all recurring tasks when the account operator selects external scheduling', async () => {
  vi.stubEnv('SHADOW_SCHEDULER', 'external')
  const resolve = vi.fn()
  await startAccountSchedule({ resolve } as unknown as AppContainer)()
  expect(resolve).not.toHaveBeenCalled()
})
