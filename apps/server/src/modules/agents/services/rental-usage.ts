import { createHash } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { rentalUsageRecords as usage } from '../../../db/schema'
import { apiError } from '../../../lib/api-error'
import { type Actor, actorHasScope, sessionActor } from '../../../security/actor'
import type { RentalDeps } from './rental.service'
import { requireRentalAccounts } from './rental-accounts'
import { payForUsage } from './rental-billing'
import { tokenQuote } from './rental-pricing'

export type UsageReport = {
  startedAt: string
  endedAt?: string
  durationMinutes: number
  tokensConsumed?: number
  usageEventId?: string
}
export type UsageDecision = {
  decision: 'approved' | 'declined'
  expectedAmount: number
  idempotencyKey: string
}

// Owners issue their Bot credentials. Bot reports are evidence only.
// Time, electricity and messages come exclusively from platform meters.
export async function recordAgentReport(
  deps: RentalDeps,
  contractId: string,
  data: UsageReport,
  actor?: Actor,
) {
  return deps.db.transaction(async (tx) => {
    const contract = await deps.rentalContractDao.lockById(contractId, tx)
    if (!contract) throw Object.assign(new Error('Contract not found'), { status: 404 })
    if (
      contract.status !== 'active' ||
      contract.terminatedAt ||
      contract.startsAt > new Date() ||
      (contract.expiresAt && contract.expiresAt <= new Date())
    ) {
      throw Object.assign(new Error('Contract is not active'), { status: 400 })
    }
    if (!actor || actor.kind !== 'bot') {
      throw Object.assign(new Error('Usage recording requires a Bot actor'), { status: 403 })
    }
    if (!actorHasScope(actor, 'rental:usage:write')) {
      throw Object.assign(new Error('Bot actor is missing rental usage capability'), {
        status: 403,
      })
    }
    const listing = await deps.agentListingDao.findById(contract.listingId, tx)
    if (!listing?.botId) {
      throw Object.assign(new Error('Contract is not bound to a Bot listing'), { status: 403 })
    }
    const agent = await deps.agentDao.findByUserId(actor.userId, tx)
    if (!agent || agent.id !== listing.botId) {
      throw Object.assign(new Error('Bot is not bound to this rental contract'), {
        status: 403,
      })
    }

    if (
      (actor.botId && actor.botId !== agent.id) ||
      (actor.ownerId && actor.ownerId !== contract.ownerId)
    )
      throw apiError('RENTAL_BOT_MISMATCH', 403)
    const startedAt = new Date(data.startedAt)
    const endedAt = data.endedAt ? new Date(data.endedAt) : undefined
    const durationMinutes = data.durationMinutes
    const tokensConsumed = data.tokensConsumed ?? 0
    const usageEventId =
      data.usageEventId ??
      'report:' +
        createHash('sha256')
          .update(JSON.stringify([startedAt, endedAt, durationMinutes, tokensConsumed]))
          .digest('hex')
    const existing = await deps.rentalUsageDao.findByUsageEventId(contractId, usageEventId, tx)
    if (existing) {
      if (
        existing.startedAt &&
        (existing.startedAt.getTime() !== startedAt.getTime() ||
          existing.endedAt?.getTime() !== endedAt?.getTime() ||
          existing.durationMinutes !== durationMinutes ||
          existing.tokensConsumed !== tokensConsumed)
      )
        throw apiError('RENTAL_USAGE_CONFLICT', 409)
      return existing
    }
    if (agent.ownerId !== contract.ownerId) throw apiError('RENTAL_BOT_MISMATCH', 403)
    if (
      !Number.isFinite(+startedAt) ||
      startedAt < contract.startsAt ||
      +startedAt > Date.now() ||
      (endedAt && (!Number.isFinite(+endedAt) || endedAt < startedAt || +endedAt > Date.now())) ||
      !Number.isSafeInteger(tokensConsumed) ||
      tokensConsumed < 0 ||
      tokensConsumed > 2147483647
    )
      throw apiError('RENTAL_REPORT_INVALID', 400)
    const pending = tokensConsumed > 0 && contract.listingSnapshot?.tokenFeePassthrough === true
    const created = await deps.rentalUsageDao.create(
      {
        contractId,
        usageEventId,
        startedAt,
        endedAt,
        durationMinutes,
        tokensConsumed,
        billingStatus: pending ? 'pending' : 'included',
        tokenCost: 0,
        platformFee: 0,
        totalCost: 0,
      },
      tx,
    )
    if (!created) throw new Error('Missing rental report')
    return created
  })
}

export function reviewAgentReport(
  deps: RentalDeps,
  contractId: string,
  usageId: string,
  actor: Actor,
  input: UsageDecision,
) {
  const { userId } = sessionActor(actor)
  return deps.db.transaction(async (tx) => {
    const contract = await deps.rentalContractDao.lockById(contractId, tx)
    if (!contract || userId !== contract.tenantId) throw apiError('RENTAL_CONTRACT_NOT_FOUND', 404)
    const query = and(eq(usage.id, usageId), eq(usage.contractId, contractId))
    await deps.economyIdempotencyService.once(
      tx,
      {
        actorUserId: userId,
        action: 'rental.usage',
        key: input.idempotencyKey,
        request: {
          usageId,
          contractId,
          decision: input.decision,
          expectedAmount: input.expectedAmount,
        },
      },
      async () => {
        const [report] = await tx.select().from(usage).where(query).for('update')
        if (!report) throw apiError('RENTAL_USAGE_NOT_FOUND', 404)
        if (
          report.billingStatus !== 'pending' ||
          contract.listingSnapshot?.tokenFeePassthrough !== true ||
          report.tokensConsumed <= 0
        )
          throw apiError('RENTAL_USAGE_NOT_PENDING', 409)
        const approved = input.decision === 'approved'
        const charge = tokenQuote(approved ? report.tokensConsumed : 0, contract.platformFeeRate)
        if (charge.totalCost !== input.expectedAmount) throw apiError('RENTAL_AMOUNT_CHANGED', 409)
        if (approved) {
          await requireRentalAccounts(tx, contract.tenantId, contract.ownerId)
          if (
            contract.status !== 'active' ||
            contract.terminatedAt ||
            contract.startsAt > new Date() ||
            (contract.expiresAt && contract.expiresAt <= new Date())
          )
            throw apiError('RENTAL_ENDED', 409)
          if (charge.totalCost + contract.totalCost > 2147483647)
            throw apiError('RENTAL_AMOUNT_LIMIT', 409)
          await payForUsage(deps, tx, contract, { id: usageId, ...charge }, '（已确认 Token 用量）')
        }
        await tx
          .update(usage)
          .set({ ...charge, billingStatus: input.decision, reviewedAt: new Date() })
          .where(query)
        return usageId
      },
    )
    const [row] = await tx.select().from(usage).where(query)
    if (!row) throw apiError('RENTAL_USAGE_NOT_FOUND', 404)
    return row
  })
}
