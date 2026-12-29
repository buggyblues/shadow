import { createHash } from 'node:crypto'

const CLOUD_HOURLY_BILLING_INTERVAL_MS = 15 * 60 * 1000
const CLOUD_HOURLY_BILLING_MICROS_PER_COIN = 1_000_000

export type CloudHourlyBillingCharge = {
  intervals: number
  amountMicros: number
  billedUntil: Date
}

export function resolveCloudDestroyBillingCutoff(
  deployment: {
    errorMessage?: string | null
    updatedAt?: Date | null
    lastHourlyBilledAt?: Date | null
  },
  now = new Date(),
): Date | null {
  const phase = deployment.errorMessage?.trim().toLowerCase()
  // Only a runtime that was actively deployed when deletion was requested has
  // unsettled usage. Pending, deploying, paused and failed instances have no
  // final interval to charge. The source status is persisted with the intent
  // so the asynchronous worker does not need to infer it after the transition.
  if (phase === 'destroy:queued:deployed' && deployment.lastHourlyBilledAt) {
    return deployment.updatedAt ?? now
  }
  if (phase?.startsWith('destroy:')) return null
  return null
}

export function createCloudHourlyBillingReferenceId(deploymentId: string, billedUntil: Date) {
  const bytes = createHash('sha256')
    .update(`cloud-hourly:${deploymentId}:${billedUntil.toISOString()}`)
    .digest()

  bytes[6] = (bytes[6]! & 0x0f) | 0x50
  bytes[8] = (bytes[8]! & 0x3f) | 0x80

  const hex = bytes.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export function calculateCloudHourlyBillingCharge(input: {
  lastBilledAt: Date
  now: Date
  hourlyCost: number
}): CloudHourlyBillingCharge | null {
  if (!Number.isFinite(input.hourlyCost) || input.hourlyCost <= 0) return null
  const elapsedMs = input.now.getTime() - input.lastBilledAt.getTime()
  const intervals = Math.floor(elapsedMs / CLOUD_HOURLY_BILLING_INTERVAL_MS)
  if (intervals <= 0) return null

  const billedUntil = new Date(
    input.lastBilledAt.getTime() + intervals * CLOUD_HOURLY_BILLING_INTERVAL_MS,
  )
  const amountMicros = Math.round(
    (input.hourlyCost *
      intervals *
      CLOUD_HOURLY_BILLING_INTERVAL_MS *
      CLOUD_HOURLY_BILLING_MICROS_PER_COIN) /
      (60 * 60 * 1000),
  )
  if (amountMicros <= 0) return null

  return { intervals, amountMicros, billedUntil }
}
