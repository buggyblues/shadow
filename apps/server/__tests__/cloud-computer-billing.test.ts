import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  calculateCloudHourlyBillingCharge,
  createCloudHourlyBillingReferenceId,
  resolveCloudDestroyBillingCutoff,
} from '../src/lib/cloud-computer-billing'

describe('calculateCloudHourlyBillingCharge', () => {
  it('bills deployment runtime in 15-minute increments at 1 Shrimp Coin per hour', () => {
    const charge = calculateCloudHourlyBillingCharge({
      lastBilledAt: new Date('2026-05-08T00:00:00.000Z'),
      now: new Date('2026-05-08T00:44:59.000Z'),
      hourlyCost: 1,
    })

    expect(charge).toEqual({
      intervals: 2,
      amountMicros: 500_000,
      billedUntil: new Date('2026-05-08T00:30:00.000Z'),
    })
  })

  it('waits until a full 15-minute precision window has elapsed', () => {
    expect(
      calculateCloudHourlyBillingCharge({
        lastBilledAt: new Date('2026-05-08T00:00:00.000Z'),
        now: new Date('2026-05-08T00:14:59.000Z'),
        hourlyCost: 1,
      }),
    ).toBeNull()
  })
})

describe('createCloudHourlyBillingReferenceId', () => {
  it('creates a stable UUID per deployment billing window', () => {
    const deploymentId = '105eaf9f-d1b9-4c18-9990-d26975878422'
    const billedUntil = new Date('2026-05-08T00:30:00.000Z')

    const referenceId = createCloudHourlyBillingReferenceId(deploymentId, billedUntil)

    expect(referenceId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    expect(referenceId).toBe(createCloudHourlyBillingReferenceId(deploymentId, billedUntil))
    expect(referenceId).not.toBe(
      createCloudHourlyBillingReferenceId(deploymentId, new Date('2026-05-08T00:45:00.000Z')),
    )
  })
})

describe('resolveCloudDestroyBillingCutoff', () => {
  it('stops billing at the first deletion request and does not bill retries', () => {
    const queuedAt = new Date('2026-07-13T08:00:00.000Z')
    const now = new Date('2026-07-13T08:05:00.000Z')
    const billingStartedAt = new Date('2026-07-13T07:00:00.000Z')

    expect(
      resolveCloudDestroyBillingCutoff(
        {
          errorMessage: 'destroy:queued:deployed',
          updatedAt: queuedAt,
          lastHourlyBilledAt: billingStartedAt,
        },
        now,
      ),
    ).toEqual(queuedAt)
    expect(
      resolveCloudDestroyBillingCutoff(
        {
          errorMessage: 'destroy:retry_queued',
          updatedAt: now,
          lastHourlyBilledAt: billingStartedAt,
        },
        now,
      ),
    ).toBeNull()
    expect(
      resolveCloudDestroyBillingCutoff(
        {
          errorMessage: 'destroy:removing_resources',
          updatedAt: now,
          lastHourlyBilledAt: billingStartedAt,
        },
        now,
      ),
    ).toBeNull()
  })

  it('does not charge a deployment that never reached ready when it is deleted', () => {
    expect(
      resolveCloudDestroyBillingCutoff(
        {
          errorMessage: 'destroy:queued:failed',
          updatedAt: new Date('2026-07-13T08:00:00.000Z'),
          lastHourlyBilledAt: null,
        },
        new Date('2026-07-13T08:05:00.000Z'),
      ),
    ).toBeNull()
  })
})

describe('cloud computer billing migration', () => {
  it('restores metering only for active Cloud Computer deployments created by the old policy', () => {
    const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '../src/db/migrations')
    const migration = readFileSync(
      join(migrationsDir, '0110_restore_cloud_computer_metering.sql'),
      'utf8',
    )

    expect(migration).toContain('"hourly_cost" = 1')
    expect(migration).toContain('"hourly_cost" = 0')
    expect(migration).toContain('"config_snapshot" ? \'cloudComputer\'')
    expect(migration).toContain('"saas_mode" = true')
    expect(migration).toContain('"status"::text IN')
    expect(migration).not.toContain("'destroyed'")
  })
})
