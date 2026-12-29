import type { AppContainer } from '../../bootstrap/services'
import { apiError } from '../../lib/api-error'
import type { AgentListingDao } from './data/agent-listing.dao'
import type {
  RentalContractDao,
  RentalUsageDao,
  RentalViolationDao,
} from './data/rental-contract.dao'
import { tokenQuote } from './services/rental-pricing'

export type Rental = NonNullable<Awaited<ReturnType<RentalContractDao['findById']>>>
type Usage = Awaited<ReturnType<RentalUsageDao['findByContractId']>>[number]
type Violation = Awaited<ReturnType<RentalViolationDao['findByContractId']>>[number]

export function page<T>(rows: T[], { limit, offset }: { limit: number; offset: number }) {
  return { items: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null }
}

export async function participant(container: AppContainer, id: string, userId: string) {
  const contract = await container.resolve('rentalContractDao').findById(id)
  if (!contract || !(contract.tenantId === userId || contract.ownerId === userId))
    throw apiError('RENTAL_CONTRACT_NOT_FOUND', 404)
  return contract
}

const effective = (r: Rental) =>
  r.status === 'active' &&
  !r.terminatedAt &&
  r.startsAt <= new Date() &&
  (!r.expiresAt || r.expiresAt > new Date())
function snapshotId(value: unknown) {
  return typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value)
    ? value
    : null
}

type Listing = NonNullable<Awaited<ReturnType<AgentListingDao['findById']>>>
export function ownedListing(row: Listing & { isRented?: boolean }) {
  return {
    id: row.id,
    botId: row.botId,
    title: row.title,
    description: row.description,
    skills: row.skills ?? [],
    guidelines: row.guidelines,
    deviceTier: row.deviceTier,
    osType: row.osType,
    deviceInfo: row.deviceInfo ?? {},
    softwareTools: row.softwareTools ?? [],
    tokenFeePassthrough: row.tokenFeePassthrough,
    depositAmount: row.depositAmount,
    baseDailyRate: row.baseDailyRate,
    messageFee: row.messageFee,
    listingStatus: row.listingStatus,
    availableFrom: row.availableFrom,
    availableUntil: row.availableUntil,
    tags: row.tags ?? [],
    isRented: row.isRented ?? false,
  }
}

export function contractView(r: Rental) {
  const snapshot = r.listingSnapshot
  return {
    id: r.id,
    contractNo: r.contractNo,
    listingId: r.listingId,
    ownerId: r.ownerId,
    tenantId: r.tenantId,
    title: typeof snapshot?.title === 'string' ? snapshot.title : null,
    botId: snapshotId(snapshot?.botId),
    botUserId: snapshotId(snapshot?.botUserId),
    status: r.status,
    effective: effective(r),
    startsAt: r.startsAt,
    expiresAt: r.expiresAt,
    terminatedAt: r.terminatedAt,
    terminationReason: r.terminationReason,
    tenantAgreedAt: r.tenantAgreedAt,
    platformFeeRate: r.platformFeeRate,
    tokenFeePassthrough: snapshot?.tokenFeePassthrough === true,
    baseDailyRate: r.baseDailyRate,
    messageFee: r.messageFee,
    depositAmount: r.depositAmount,
    totalCost: r.totalCost,
    messageCount: r.messageCount,
    lastBilledMessageCount: r.lastBilledMessageCount,
    ownerTerms: r.ownerTerms,
    platformTerms: r.platformTerms,
  }
}

export function reportView(r: Violation) {
  return {
    id: r.id,
    contractId: r.contractId,
    reporterId: r.reporterId,
    violatorId: r.violatorId,
    violationType: r.violationType,
    description: r.description,
    penaltyAmount: r.penaltyAmount,
    isPenaltyPaid: r.isPenaltyPaid,
    createdAt: r.createdAt,
    resolvedAt: r.resolvedAt,
  }
}

export function usageView(row: Usage, contract: Rental) {
  const pending = row.billingStatus === 'pending' && effective(contract)
  const quote = tokenQuote(pending ? row.tokensConsumed : 0, contract.platformFeeRate)
  return {
    id: row.id,
    contractId: row.contractId,
    billingStatus: row.billingStatus,
    reviewedAt: row.reviewedAt,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    durationMinutes: row.durationMinutes,
    tokensConsumed: row.tokensConsumed,
    tokenCost: row.tokenCost,
    platformFee: row.platformFee,
    totalCost: row.totalCost,
    baseRentalCost: row.baseRentalCost,
    messageCost: row.messageCost,
    usageMessageCount: row.usageMessageCount,
    pendingTokenCost: quote.tokenCost,
    pendingPlatformFee: quote.platformFee,
    pendingAmount: quote.totalCost,
  }
}
