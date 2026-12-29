import type { DatabaseTransaction } from '../../../db'
import { apiError } from '../../../lib/api-error'
import type { LedgerService } from '../../billing/services/ledger.service'
import type { AgentDao } from '../data/agent.dao'
import type { AgentListingDao } from '../data/agent-listing.dao'
import type { RentalContractDao, RentalUsageDao } from '../data/rental-contract.dao'
import { effectiveAgentStatus } from './bot.service'
import { rentalAccountsActive } from './rental-accounts'
import { rentalFee } from './rental-pricing'

const DAY_MS = 86400000
type Contract = NonNullable<Awaited<ReturnType<RentalContractDao['findById']>>>
type Usage = Parameters<RentalUsageDao['create']>[0]
type Billing = {
  rentalUsageDao: RentalUsageDao
  rentalContractDao: RentalContractDao
  ledgerService: LedgerService
  agentDao: AgentDao
  agentListingDao: AgentListingDao
}

export function dailyChargeDue(contract: Contract, clock: Date) {
  return (
    contract.baseDailyRate > 0 &&
    clock.getTime() - (contract.lastBilledDailyAt ?? contract.startsAt).getTime() >= DAY_MS
  )
}

/** One usage record owns both ledger entries. A contract may be billed many times. */
export async function settleUsage(
  deps: Billing,
  tx: DatabaseTransaction,
  contract: Contract,
  data: Omit<Usage, 'contractId' | 'billingStatus'>,
  reason: string,
) {
  const usage = await deps.rentalUsageDao.create(
    { ...data, billingStatus: 'platform', contractId: contract.id },
    tx,
  )
  if (!usage) throw new Error('Missing rental usage')
  await payForUsage(deps, tx, contract, usage, reason)
  return usage
}

export async function payForUsage(
  deps: Billing,
  tx: DatabaseTransaction,
  contract: Contract,
  data: { id: string; totalCost: number; platformFee: number },
  reason: string,
) {
  const reference = { referenceId: data.id, referenceType: 'rental_usage' }
  if (data.totalCost > 0) {
    await deps.ledgerService.debit(
      {
        ...reference,
        userId: contract.tenantId,
        amount: data.totalCost,
        type: 'purchase',
        note: `Bot 使用费${reason} - 合同 ${contract.contractNo}`,
      },
      tx,
    )
    const payout = data.totalCost - data.platformFee
    if (payout > 0)
      await deps.ledgerService.credit(
        {
          ...reference,
          userId: contract.ownerId,
          amount: payout,
          type: 'settlement',
          note: `Bot 出租收入${reason} - 合同 ${contract.contractNo}`,
        },
        tx,
      )
    await deps.rentalContractDao.addCost(contract.id, data.totalCost, tx)
  }
}

export async function billRental(
  deps: Billing,
  tx: DatabaseTransaction,
  id: string,
  final = false,
) {
  const contract = await deps.rentalContractDao.lockById(id, tx)
  const clock = new Date()
  if (
    !contract ||
    contract.status !== 'active' ||
    contract.terminatedAt ||
    contract.startsAt > clock
  )
    return 0
  const expired = contract.expiresAt !== null && contract.expiresAt <= clock
  if (expired && !final) return 0
  // A lease expiring on a day boundary does not start a further paid
  // day.
  const now = expired ? new Date(contract.expiresAt!.getTime() - 1) : clock
  const last = contract.lastBilledDailyAt ?? contract.startsAt
  const days = Math.max(0, Math.floor((now.getTime() - last.getTime()) / DAY_MS))
  const messages = Math.max(0, contract.messageCount - contract.lastBilledMessageCount)
  if (days === 0 && messages === 0) return 0
  const listing = await deps.agentListingDao.findById(contract.listingId, tx)
  const agent = listing?.botId ? await deps.agentDao.findById(listing.botId, tx) : null
  const active = await rentalAccountsActive(tx, contract.tenantId, contract.ownerId)
  const current =
    !!agent &&
    listing?.ownerId === contract.ownerId &&
    agent.ownerId === contract.ownerId &&
    (!contract.listingSnapshot?.botId || contract.listingSnapshot.botId === agent.id) &&
    (!contract.listingSnapshot?.botUserId || contract.listingSnapshot.botUserId === agent.userId)
  const online = current && active && effectiveAgentStatus(agent) === 'running'
  const defaults = { endedAt: now, tokensConsumed: 0, tokenCost: 0 }
  // Only work admitted before a restriction can draw on the matching hold.
  const baseRentalCost = online && !expired ? contract.baseDailyRate * days : 0
  const messageCost = messages * contract.messageFee
  if (messages > 0)
    await deps.ledgerService.reserveRentalMessages(tx, contract.tenantId, contract.id, 0, {
      expected: messageCost + rentalFee(messageCost, contract.platformFeeRate),
      allowUnreserved: active,
    })
  const subtotal = baseRentalCost + messageCost
  const data = {
    ...defaults,
    startedAt: last,
    durationMinutes: days * 1440,
    baseRentalCost,
    usageMessageCount: messages,
    messageCost,
  }
  // Advance offline days too, so coming back online cannot charge skipped days.
  const cursor = {
    ...(days > 0 ? { lastBilledDailyAt: new Date(last.getTime() + days * DAY_MS) } : {}),
    ...(messages > 0 ? { lastBilledMessageCount: contract.messageCount } : {}),
  }
  const platformFee = rentalFee(subtotal, contract.platformFeeRate)
  const totalCost = subtotal + platformFee
  if (
    !Number.isSafeInteger(totalCost) ||
    totalCost < 0 ||
    totalCost > 2147483647 - contract.totalCost
  )
    throw apiError('RENTAL_AMOUNT_LIMIT', 409)
  if (totalCost > 0)
    await settleUsage(deps, tx, contract, { ...data, totalCost, platformFee }, '（自动结算）')
  await deps.rentalContractDao.update(id, cursor, tx)
  return totalCost
}
