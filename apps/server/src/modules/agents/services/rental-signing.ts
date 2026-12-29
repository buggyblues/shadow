import { nanoid } from 'nanoid'
import type { DatabaseTransaction } from '../../../db'
import { apiError } from '../../../lib/api-error'
import { getBotMode } from './bot-access'
import type { RentalDeps } from './rental.service'
import { requireRentalAccounts } from './rental-accounts'
import { settleUsage } from './rental-billing'
import { quoteRental } from './rental-pricing'

export type SignRentalInput = {
  listingId: string
  durationHours: number
  agreedToTerms: true
  quoteId: string
  idempotencyKey: string
}

export function signRental(deps: RentalDeps, tenantId: string, data: SignRentalInput) {
  if (data.agreedToTerms !== true) throw apiError('RENTAL_TERMS_REQUIRED', 400)
  return deps.db.transaction(async (tx) => {
    if (!data.quoteId || !data.idempotencyKey) throw apiError('RENTAL_QUOTE_REQUIRED', 400)
    let agent: { id: string; userId: string } | undefined
    const id = await deps.economyIdempotencyService.once(
      tx,
      {
        actorUserId: tenantId,
        action: 'rental.sign',
        key: data.idempotencyKey,
        request: {
          listingId: data.listingId,
          quoteId: data.quoteId,
          durationHours: data.durationHours,
        },
      },
      async () => {
        const result = await activate(deps, tx, tenantId, data)
        agent = result.agent
        return result.updated.id
      },
    )
    const updated = await deps.rentalContractDao.findById(id, tx)
    if (!updated || updated.tenantId !== tenantId) throw apiError('RENTAL_CONTRACT_NOT_FOUND', 404)
    return { updated, agent }
  })
}

async function activate(
  deps: RentalDeps,
  tx: DatabaseTransaction,
  tenantId: string,
  data: SignRentalInput,
) {
  const listing = await deps.agentListingDao.lockById(data.listingId, tx)
  if (!listing) throw Object.assign(new Error('Listing not found'), { status: 404 })

  // Cannot rent own listing
  if (listing.ownerId === tenantId) {
    throw Object.assign(new Error('Cannot rent your own listing'), { status: 400 })
  }

  // Check listing is available
  if (listing.listingStatus !== 'active') {
    throw Object.assign(new Error('Listing is not available'), { status: 400 })
  }

  const agent = listing.botId ? await deps.agentDao.lockById(listing.botId, tx) : null
  if (!agent || agent.ownerId !== listing.ownerId) throw apiError('RENTAL_BOT_UNAVAILABLE', 409)
  await requireRentalAccounts(tx, tenantId, listing.ownerId)
  if (await deps.rentalContractDao.findActiveByTenantAndAgentId(tenantId, agent.id, tx))
    throw apiError('RENTAL_ALREADY_ACTIVE', 409)
  if (getBotMode(agent.config) !== 'shareable') throw apiError('RENTAL_BOT_UNAVAILABLE', 409)
  const existing = await deps.rentalContractDao.findActiveByListingId(data.listingId, tx)
  if (existing) {
    throw Object.assign(new Error('Listing is currently rented'), { status: 409 })
  }

  // Check time window
  const now = new Date()
  if (listing.availableFrom && new Date(listing.availableFrom) > now) {
    throw Object.assign(new Error('Listing is not yet available'), { status: 400 })
  }
  if (listing.availableUntil && new Date(listing.availableUntil) < now) {
    throw Object.assign(new Error('Listing availability has expired'), { status: 400 })
  }

  const terms = quoteRental(listing, tenantId, data.durationHours)
  if (terms.quoteId !== data.quoteId) throw apiError('RENTAL_QUOTE_CHANGED', 409)
  // Calculate dates
  const startsAt = now
  const expiresAt = new Date(now.getTime() + data.durationHours * 3600 * 1000)

  // Generate contract number
  const contractNo = `RC${Date.now().toString(36).toUpperCase()}${nanoid(6).toUpperCase()}`

  // Freeze listing snapshot
  const listingSnapshot = { ...terms.offer, botUserId: agent.userId, quoteId: terms.quoteId }

  // Create the contract
  const contract = await deps.rentalContractDao.create(
    {
      contractNo,
      listingId: listing.id,
      tenantId,
      ownerId: listing.ownerId,
      listingSnapshot,
      platformFeeRate: terms.platformFeeRate,
      depositAmount: listing.depositAmount,
      ownerTerms: listing.guidelines ?? '',
      platformTerms: terms.platformTerms,
      tenantAgreedAt: now,
      startsAt,
      expiresAt,
      baseDailyRate: listing.baseDailyRate,
      messageFee: listing.messageFee,
      lastBilledDailyAt: startsAt,
    },
    tx,
  )

  if (!contract) throw new Error('Failed to create contract')

  // Deduct deposit from tenant if configured
  if (listing.depositAmount > 0) {
    await deps.ledgerService.debit(
      {
        userId: tenantId,
        amount: listing.depositAmount,
        type: 'purchase',
        referenceId: contract.id,
        referenceType: 'rental_deposit',
        note: `租赁押金 - 合同 ${contractNo}`,
      },
      tx,
    )
  }

  if (listing.baseDailyRate > 0) {
    const firstDayCost = terms.offer.baseDailyRate
    const firstDayPlatformFee = terms.firstDayFee
    const firstDayTotal = firstDayCost + firstDayPlatformFee

    await settleUsage(
      deps,
      tx,
      contract,
      {
        startedAt: startsAt,
        endedAt: startsAt,
        durationMinutes: 0,
        tokensConsumed: 0,
        tokenCost: 0,
        platformFee: firstDayPlatformFee,
        totalCost: firstDayTotal,
        baseRentalCost: firstDayCost,
        usageMessageCount: 0,
        messageCost: 0,
      },
      '（首日）',
    )
  }
  const updated = await deps.rentalContractDao.update(
    contract.id,
    {
      status: 'active',
    },
    tx,
  )
  if (!updated) throw new Error('Rental activation failed')
  await deps.agentListingDao.incrementRentalCount(listing.id, tx)
  return { updated, agent: { userId: agent.userId, id: agent.id } }
}
