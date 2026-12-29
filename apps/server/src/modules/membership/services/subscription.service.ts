import { and, asc, desc, eq, gt, lte } from 'drizzle-orm'
import type { Database, DatabaseTransaction } from '../../../db'
import {
  membershipPlans,
  membershipSubscriptions as subscriptions,
  membershipPeriods as periods,
} from '../../../db/schema'
import { apiError } from '../../../lib/api-error'
import type { Actor } from '../../../security/actor'
import { sessionActor } from '../../../security/actor'
import { lockEconomyAccount } from '../../../security/economy-account'
import type { EconomyIdempotencyService } from '../../billing/services/economy-idempotency.service'
import type { InviteCodeDao } from '../../social/data/invite-code.dao'
import {
  billPeriod,
  currentPeriod,
  earnPeriodReward,
  endOfTerm,
  expirationReason,
  purchaseAmount,
  refundPeriod,
  type PeriodServices,
  type Subscription,
} from '../periods'

const scheduler: Actor = {
  kind: 'system',
  service: 'membership',
  capabilities: ['membership:renew'],
}
type Purchase = {
  planId: string
  expectedAmount: number
  autoRenew: boolean
  method: Subscription['method']
  idempotencyKey: string
}
const active = (userId: string) =>
  and(eq(subscriptions.userId, userId), eq(subscriptions.status, 'active'))
async function lockPlan(tx: DatabaseTransaction, id: string) {
  const [plan] = await tx
    .select()
    .from(membershipPlans)
    .where(eq(membershipPlans.id, id))
    .for('share')
  if (!plan) throw apiError('MEMBERSHIP_PLAN_NOT_FOUND', 404)
  return plan
}
async function byId(tx: DatabaseTransaction, userId: string, id: string) {
  const [item] = await tx
    .select()
    .from(subscriptions)
    .where(and(eq(subscriptions.id, id), eq(subscriptions.userId, userId)))
  if (!item) throw apiError('MEMBERSHIP_SUBSCRIPTION_NOT_FOUND', 404)
  return item
}

export class SubscriptionService {
  constructor(
    private deps: PeriodServices & {
      db: Database
      inviteCodeDao: InviteCodeDao
      economyIdempotencyService: EconomyIdempotencyService
    },
  ) {}

  async current(userId: string) {
    const now = new Date()
    const [item] = await this.deps.db
      .select()
      .from(subscriptions)
      .where(
        and(active(userId), lte(subscriptions.startedAt, now), gt(subscriptions.expiresAt, now)),
      )
    return item ?? null
  }

  async history(userId: string, limit: number, offset: number) {
    const rows = await this.deps.db
      .select({ period: periods, subscription: subscriptions, plan: membershipPlans })
      .from(periods)
      .innerJoin(subscriptions, eq(periods.subscriptionId, subscriptions.id))
      .innerJoin(membershipPlans, eq(subscriptions.planId, membershipPlans.id))
      .where(eq(periods.userId, userId))
      .orderBy(desc(periods.createdAt), desc(periods.id))
      .limit(limit + 1)
      .offset(offset)
    return { items: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null }
  }

  async purchase(actor: Actor, input: Purchase) {
    const userId = sessionActor(actor).userId
    return this.deps.db.transaction(async (tx) => {
      const account = await lockEconomyAccount(tx, userId)
      const id = await this.deps.economyIdempotencyService.once(
        tx,
        {
          actorUserId: userId,
          action: 'membership.purchase',
          key: input.idempotencyKey,
          request: input,
        },
        async () => {
          if (account.economy !== 'normal' || !!account.suspendedAt)
            throw apiError('ECONOMY_USER_RESTRICTED', 403)
          if (account.admin || (await this.deps.inviteCodeDao.findByUsedBy(userId, tx)))
            throw apiError('PERMANENT_MEMBER', 409)
          const plan = await lockPlan(tx, input.planId)
          const amount = purchaseAmount(plan, input)
          const [prior] = await tx.select().from(subscriptions).where(active(userId)).for('update')
          const now = new Date()
          if (prior) {
            if (prior.expiresAt > now) throw apiError('MEMBERSHIP_ALREADY_ACTIVE', 409)
            await earnPeriodReward(this.deps, tx, await currentPeriod(tx, prior))
            await this.expire(tx, prior, 'replaced')
          }
          const [subscription] = await tx
            .insert(subscriptions)
            .values({
              userId,
              amount,
              planId: plan.id,
              method: input.method,
              autoRenew: input.autoRenew,
              startedAt: now,
              expiresAt: endOfTerm(now, plan),
            })
            .returning()
          if (!subscription) throw apiError('MEMBERSHIP_SUBSCRIPTION_MISSING', 500)
          await billPeriod(this.deps, tx, actor, subscription, plan, now, false)
          return subscription.id
        },
      )
      return byId(tx, userId, id)
    })
  }

  async consent(
    actor: Actor,
    id: string,
    input: { autoRenew: boolean; expectedAmount?: number; idempotencyKey: string },
  ) {
    const userId = sessionActor(actor).userId
    return this.deps.db.transaction(async (tx) => {
      const account = await lockEconomyAccount(tx, userId)
      const action = 'membership.consent'
      await this.deps.economyIdempotencyService.once(
        tx,
        { actorUserId: userId, key: input.idempotencyKey, action, request: { id, ...input } },
        async () => {
          const subscription = await byId(tx, userId, id)
          if (input.autoRenew) {
            if (account.economy !== 'normal' || !!account.suspendedAt)
              throw apiError('ECONOMY_USER_RESTRICTED', 403)
            if (account.admin || (await this.deps.inviteCodeDao.findByUsedBy(userId, tx)))
              throw apiError('PERMANENT_MEMBER', 409)
            const plan = await lockPlan(tx, subscription.planId)
            purchaseAmount(plan, {
              method: subscription.method,
              autoRenew: true,
              expectedAmount: input.expectedAmount ?? 0,
            })
            if (input.expectedAmount !== subscription.amount)
              throw apiError('MEMBERSHIP_QUOTE_CHANGED', 409)
          }
          const now = new Date()
          if (
            subscription.status !== 'active' ||
            (input.autoRenew && subscription.expiresAt <= now)
          )
            throw apiError('MEMBERSHIP_PERIOD_CLOSED', 409)
          await tx
            .update(subscriptions)
            .set({
              autoRenew: input.autoRenew,
              reason: input.autoRenew ? null : 'user_cancelled',
              updatedAt: now,
            })
            .where(eq(subscriptions.id, id))
          await this.deps.economyAuditService.record(
            {
              actor,
              action,
              resource: { kind: 'membership_subscription', id },
              idempotencyKey: input.idempotencyKey,
              metadata: { autoRenew: input.autoRenew, amount: subscription.amount },
              result: 'succeeded',
            },
            tx,
          )
          return id
        },
      )
      return byId(tx, userId, id)
    })
  }

  async refund(
    actor: Actor,
    id: string,
    input: { periodId: string; reason: string; idempotencyKey: string },
  ) {
    const actorUserId = sessionActor(actor).userId
    return this.deps.db.transaction(async (tx) => {
      const [row] = await tx
        .select({ userId: subscriptions.userId })
        .from(subscriptions)
        .where(eq(subscriptions.id, id))
      if (!row) throw apiError('MEMBERSHIP_SUBSCRIPTION_NOT_FOUND', 404)
      const { userId } = row
      await lockEconomyAccount(tx, userId, actor)
      if (userId === actorUserId) throw apiError('SELF_ADJUSTMENT_DENIED', 403)
      const action = 'membership.refund'
      await this.deps.economyIdempotencyService.once(
        tx,
        { actorUserId, key: input.idempotencyKey, action, request: { id, ...input } },
        async () => {
          const [subscription] = await tx
            .select()
            .from(subscriptions)
            .where(and(active(userId), eq(subscriptions.id, id)))
            .for('update')
          if (!subscription) throw apiError('MEMBERSHIP_PERIOD_CLOSED', 409)
          const period = await currentPeriod(tx, subscription)
          if (period.id !== input.periodId) throw apiError('MEMBERSHIP_PERIOD_CONFLICT', 409)
          const now = new Date()
          await refundPeriod(this.deps, tx, period, now)
          await tx
            .update(subscriptions)
            .set({ status: 'refunded', autoRenew: false, reason: 'refunded', updatedAt: now })
            .where(eq(subscriptions.id, id))
          await this.deps.economyAuditService.record(
            {
              actor,
              action,
              resource: { kind: 'membership_period', id: period.id },
              scope: { kind: 'user', id: userId },
              idempotencyKey: input.idempotencyKey,
              metadata: { reason: input.reason, amount: period.amount, method: period.method },
              result: 'succeeded',
            },
            tx,
          )
          return id
        },
      )
      return byId(tx, userId, id)
    })
  }

  async redeemInvite(userId: string, inviteId: string) {
    return this.deps.db.transaction(async (tx) => {
      const user = await lockEconomyAccount(tx, userId)
      if (user.admin || (await this.deps.inviteCodeDao.findByUsedBy(userId, tx))) return
      if (!(await this.deps.inviteCodeDao.markUsed(inviteId, userId, tx)))
        throw apiError('INVALID_INVITE_CODE', 400)
      await tx
        .update(subscriptions)
        .set({ autoRenew: false, reason: 'permanent_membership', updatedAt: new Date() })
        .where(and(active(userId), eq(subscriptions.autoRenew, true)))
    })
  }

  private async expire(tx: DatabaseTransaction, subscription: Subscription, reason: string) {
    await tx
      .update(subscriptions)
      .set({ status: 'expired', autoRenew: false, reason, updatedAt: new Date() })
      .where(eq(subscriptions.id, subscription.id))
    await this.deps.economyAuditService.record(
      {
        actor: scheduler,
        action: 'membership.expire',
        resource: { kind: 'membership_subscription', id: subscription.id },
        result: 'succeeded',
        metadata: { reason },
      },
      tx,
    )
  }

  async processDue(now = new Date(), limit = 100) {
    const due = await this.deps.db
      .select({ id: subscriptions.id, userId: subscriptions.userId, planId: subscriptions.planId })
      .from(subscriptions)
      .where(and(eq(subscriptions.status, 'active'), lte(subscriptions.expiresAt, now)))
      .orderBy(asc(subscriptions.expiresAt), asc(subscriptions.id))
      .limit(limit)
    const counts = { renewed: 0, expired: 0, skipped: 0, failed: 0 }
    for (const { id, userId, planId } of due) {
      try {
        const state = await this.deps.db.transaction(async (tx) => {
          const account = await lockEconomyAccount(tx, userId)
          const plan = await lockPlan(tx, planId)
          const [current] = await tx
            .select()
            .from(subscriptions)
            .where(and(active(userId), eq(subscriptions.id, id), lte(subscriptions.expiresAt, now)))
            .for('update')
          if (!current) return 'skipped' as const
          const paid = await currentPeriod(tx, current)
          await earnPeriodReward(this.deps, tx, paid)
          const lifetime =
            account.admin || !!(await this.deps.inviteCodeDao.findByUsedBy(userId, tx))
          const reason = expirationReason(
            current,
            plan,
            account.economy !== 'normal' || !!account.suspendedAt,
            lifetime,
            now,
          )
          if (reason) {
            await this.expire(tx, current, reason)
            return 'expired' as const
          }
          try {
            await tx.transaction(async (payment) => {
              const expiresAt = endOfTerm(now, plan)
              await billPeriod(
                this.deps,
                payment,
                scheduler,
                { ...current, expiresAt },
                plan,
                now,
                true,
              )
              await payment
                .update(subscriptions)
                .set({ expiresAt, reason: null, updatedAt: now })
                .where(eq(subscriptions.id, id))
            })
            return 'renewed' as const
          } catch (error) {
            if ((error as { code?: string }).code !== 'WALLET_INSUFFICIENT_BALANCE') throw error
            await this.expire(tx, current, 'insufficient_balance')
            return 'expired' as const
          }
        })
        counts[state]++
      } catch {
        counts.failed++
      }
    }
    return counts
  }
}
