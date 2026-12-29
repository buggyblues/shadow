import { describe, expect, it } from 'vitest'
import {
  assessComputers,
  type ComputerSnapshot,
  formatComputerStatus,
} from '../src/modules/compute/services/computer-status'

function snapshot(): ComputerSnapshot {
  return {
    observedAt: '2026-01-01T00:00:00Z',
    expiredNodes: 4,
    nodes: [
      {
        fingerprint: 'bbaaddffeedd',
        expiresInSeconds: 15,
        routed: true,
        admitted: true,
        fitsMinimum: true,
        budget: { cpu: 2, memoryMiB: 3072, diskMiB: 1024, slots: 2 },
        reserved: { cpu: 0, memoryMiB: 0, diskMiB: 0, slots: 0 },
      },
    ],
    machines: {
      total: 0,
      queued: 0,
      starting: 0,
      ready: 0,
      draining: 0,
      stopped: 0,
      sleeping: 0,
      recovering: 0,
      staleReady: 0,
      disconnected: 0,
      inaccessible: 0,
      leaseLost: 0,
      startFailed: 0,
      saveFailed: 0,
    },
    queue: { blocked: 0, busy: 0, dispatchable: 0, oldestWaitSeconds: null },
    sync: { lastSyncAt: null, oldestReadySyncAt: null, readyNeverSynced: 0 },
  }
}

describe('interactive computer health', () => {
  it('requires fresh, routed, admitted and sufficiently provisioned nodes', () => {
    const input = snapshot()
    expect(assessComputers({ ...input, nodes: [] })).toMatchObject({
      ok: false,
      issues: ['no_healthy_node'],
    })
    const node = input.nodes[0]!
    for (const bad of [
      { ...node, expiresInSeconds: 0 },
      { ...node, routed: false },
      { ...node, admitted: false },
      { ...node, budget: { ...node.budget, memoryMiB: 1535 } },
      { ...node, budget: { ...node.budget, diskMiB: 511 } },
    ])
      expect(assessComputers({ ...input, nodes: [bad] })).toMatchObject({
        ok: false,
        healthyNodes: 0,
        availableNodes: 0,
      })
  })

  it('separates normal saturation from an overcommitted or unschedulable fleet', () => {
    const input = snapshot()
    input.nodes[0]!.reserved = { ...input.nodes[0]!.budget }
    input.nodes[0]!.fitsMinimum = false
    input.queue.busy = 2
    const report = assessComputers(input)
    expect(report).toMatchObject({ ok: true, availableNodes: 0, healthyNodes: 1 })
    const text = formatComputerStatus(report)
    expect(text).toContain('memoryMiB=3072/3072')
    expect(text).toContain('lastSyncAt=-')
    input.nodes[0]!.reserved.diskMiB++
    input.queue.blocked++
    expect(assessComputers(input)).toMatchObject({
      ok: false,
      issues: ['over_budget', 'placement_blocked'],
    })
  })

  it('preserves independent access, lease and persistence incidents even when a gateway is healthy', () => {
    const input = snapshot()
    Object.assign(input.machines, {
      disconnected: 1,
      inaccessible: 1,
      recovering: 1,
      leaseLost: 1,
      startFailed: 1,
      saveFailed: 1,
    })
    expect(assessComputers(input)).toMatchObject({
      ok: false,
      healthyNodes: 1,
      availableNodes: 1,
      issues: [
        'heartbeat_lost',
        'access_unavailable',
        'recovering',
        'lease_lost',
        'start_failed',
        'save_failed',
      ],
    })
  })
})
