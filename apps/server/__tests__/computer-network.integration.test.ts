import { expect, it } from 'vitest'
import { verifyComputerNetwork, verifyEgressWatchdog } from '../scripts/verify-computer-network'

const bin = process.env.SHADOW_EGRESS_BIN
it.skipIf(!bin || process.platform === 'win32')(
  'keeps the relay only while gateway renewals arrive even when pipes stay open',
  async () => {
    await verifyEgressWatchdog(bin!)
  },
  18000,
)

const image = process.env.SHADOW_TEST_NETWORK_IMAGE
const denied = process.env.SHADOW_TEST_NETWORK_DENY_CIDRS
it.skipIf(!image || !denied || !bin || process.env.SHADOW_TEST_PUBLIC_HTTPS !== '1')(
  'isolates simultaneous computer networks, enforces budgets and closes a revoked tunnel',
  async () => {
    const report = await verifyComputerNetwork(image!, denied!.split(','))
    expect(report.parallelMs).toHaveLength(6)
    expect(report.revoked && report.quotaIsolated).toBe(true)
  },
  90000,
)
