import { and, desc, eq } from 'drizzle-orm'
import type { DatabaseTransaction } from '../../db'
import { membershipPlans, membershipSubscriptions, membershipPeriods } from '../../db/schema'
import { apiError } from '../../lib/api-error'
import type { Actor } from '../../security/actor'
import type { LedgerService } from '../billing/services/ledger.service'
import type { PointsService } from '../billing/services/points.service'
import type { EconomyAuditService } from '../billing/services/economy-audit.service'

export type Subscription = typeof membershipSubscriptions.$inferSelect
export type Plan = typeof membershipPlans.$inferSelect
type Period = typeof membershipPeriods.$inferSelect
export type PeriodServices = {
  ledgerService: LedgerService
  pointsService: PointsService
  economyAuditService: EconomyAuditService
}
const day = 86400000

export function endOfTerm(start: Date, plan: Pick<Plan, 'periodDays'>) {
  return new Date(start.getTime() + plan.periodDays * day)
}

export function purchaseAmount(
  plan: Pick<Plan, 'available' | 'pricePoints' | 'priceCoins'>,
  data: { method: Subscription['method']; expectedAmount: number; autoRenew: boolean },
) {
  if (!plan.available) throw apiError('MEMBERSHIP_PLAN_UNAVAILABLE', 409)
  if (data.method === 'points' && data.autoRenew) throw apiError('POINTS_RENEWAL_UNAVAILABLE', 400)
  const price = data.method === 'wallet' ? plan.priceCoins : plan.pricePoints
  if (!price || price !== data.expectedAmount) throw apiError('MEMBERSHIP_QUOTE_CHANGED', 409)
  return price
}

export function expirationReason(
  subscription: Subscription,
  plan: Plan,
  restricted: boolean,
  lifetime: boolean,
  now: Date,
) {
  if (!subscription.autoRenew || subscription.method !== 'wallet')
    return subscription.reason ?? 'term_ended'
  if (lifetime) return 'permanent_membership'
  if (restricted) return 'account_restricted'
  if (!plan.available) return 'plan_retired'
  if (plan.priceCoins !== subscription.amount) return 'price_changed'
  // A delayed worker must never collect a backlog of missed payments.
  if (now.getTime() - subscription.expiresAt.getTime() >= day) return 'renewal_window_elapsed'
  return null
}

export async function currentPeriod(tx: DatabaseTransaction, subscription: Subscription) {
  const [period] = await tx
    .select()
    .from(membershipPeriods)
    .where(
      and(
        eq(membershipPeriods.subscriptionId, subscription.id),
        eq(membershipPeriods.userId, subscription.userId),
      ),
    )
    .orderBy(desc(membershipPeriods.startsAt))
    .limit(1)
    .for('update')
  if (!period || period.refundedAt || period.endsAt.getTime() !== subscription.expiresAt.getTime())
    throw apiError('MEMBERSHIP_PERIOD_CONFLICT', 409)
  return period
}

export async function billPeriod(
  deps: PeriodServices,
  tx: DatabaseTransaction,
  actor: Actor,
  subscription: Subscription,
  plan: Plan,
  startsAt: Date,
  renewal: boolean,
) {
  const { userId, amount, autoRenew, method, id: subscriptionId } = subscription
  const [period] = await tx
    .insert(membershipPeriods)
    .values({
      userId,
      amount,
      method,
      subscriptionId,
      startsAt,
      endsAt: subscription.expiresAt,
      renewal,
      autoRenewAuthorized: autoRenew,
      rewardPoints: method === 'wallet' ? plan.rewardPoints : 0,
    })
    .returning()
  if (!period) throw apiError('MEMBERSHIP_PERIOD_MISSING', 500)
  if (method === 'wallet') {
    await deps.ledgerService.debit(
      {
        userId,
        amount,
        referenceId: period.id,
        referenceType: 'membership_period',
        note: plan.name,
      },
      tx,
    )
  } else {
    await deps.pointsService.post(tx, {
      userId,
      kind: 'redeem',
      referenceId: period.id,
      delta: -amount,
    })
  }
  await deps.economyAuditService.record(
    {
      actor,
      action: renewal ? 'membership.renew' : 'membership.subscribe',
      resource: { kind: 'membership_period', id: period.id },
      scope: { kind: 'user', id: userId },
      result: 'succeeded',
      metadata: {
        planId: plan.id,
        subscriptionId,
        amount,
        method,
        autoRenew,
        startsAt,
        endsAt: period.endsAt,
      },
    },
    tx,
  )
}

export async function earnPeriodReward(
  deps: PeriodServices,
  tx: DatabaseTransaction,
  period: Period,
) {
  if (period.rewardPoints > 0 && period.method === 'wallet') {
    await deps.pointsService.post(tx, {
      userId: period.userId,
      kind: 'earn',
      delta: period.rewardPoints,
      referenceId: period.id,
    })
  }
}

export async function refundPeriod(
  deps: PeriodServices,
  tx: DatabaseTransaction,
  period: Period,
  now: Date,
) {
  const { id: referenceId, userId, amount, method } = period
  if (now >= period.endsAt || period.refundedAt) throw apiError('MEMBERSHIP_PERIOD_CLOSED', 409)
  if (method === 'wallet') {
    await deps.ledgerService.credit(
      { userId, amount, type: 'refund', referenceId, referenceType: 'membership_period' },
      tx,
    )
  } else {
    await deps.pointsService.post(tx, { userId, kind: 'refund', delta: amount, referenceId })
  }
  await tx
    .update(membershipPeriods)
    .set({ refundedAt: now })
    .where(eq(membershipPeriods.id, referenceId))
}
