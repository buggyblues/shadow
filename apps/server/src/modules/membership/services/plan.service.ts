import { and, desc, eq } from 'drizzle-orm'
import type { Database } from '../../../db'
import { membershipPlans, membershipSubscriptions } from '../../../db/schema'
import { apiError } from '../../../lib/api-error'
import type { Actor } from '../../../security/actor'
import { sessionActor } from '../../../security/actor'
import { lockEconomyAccount } from '../../../security/economy-account'
import type { EconomyAuditService } from '../../billing/services/economy-audit.service'
import type { EconomyIdempotencyService } from '../../billing/services/economy-idempotency.service'
import type { Plan } from '../periods'

export class PlanService {
  constructor(
    private deps: {
      db: Database
      economyAuditService: EconomyAuditService
      economyIdempotencyService: EconomyIdempotencyService
    },
  ) {}
  async list(limit: number, offset: number, includeRetired = false) {
    const rows = await this.deps.db
      .select()
      .from(membershipPlans)
      .where(includeRetired ? undefined : eq(membershipPlans.available, true))
      .orderBy(desc(membershipPlans.createdAt), desc(membershipPlans.id))
      .limit(limit + 1)
      .offset(offset)
    return { items: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null }
  }

  async publish(
    actor: Actor,
    input: Pick<Plan, 'name' | 'code' | 'priceCoins' | 'periodDays' | 'rewardPoints'> & {
      pricePoints?: number
      idempotencyKey: string
    },
  ) {
    const { idempotencyKey: key, ...data } = input
    const actorUserId = sessionActor(actor).userId
    return this.deps.db.transaction(async (tx) => {
      await lockEconomyAccount(tx, actorUserId, actor)
      const action = 'membership.publish'
      const id = await this.deps.economyIdempotencyService.once(
        tx,
        { actorUserId, action, key, request: data },
        async () => {
          const [plan] = await tx
            .insert(membershipPlans)
            .values(data)
            .onConflictDoNothing()
            .returning()
          if (!plan) throw apiError('PLAN_CODE_IN_USE', 409)
          await this.deps.economyAuditService.record(
            {
              actor,
              action,
              resource: { kind: 'membership_plan', id: plan.id },
              result: 'succeeded',
              idempotencyKey: key,
              metadata: data,
            },
            tx,
          )
          return plan.id
        },
      )
      const [plan] = await tx.select().from(membershipPlans).where(eq(membershipPlans.id, id))
      if (!plan) throw apiError('MEMBERSHIP_PLAN_NOT_FOUND', 404)
      return plan
    })
  }

  async retire(actor: Actor, id: string, reason: string) {
    return this.deps.db.transaction(async (tx) => {
      await lockEconomyAccount(tx, sessionActor(actor).userId, actor)
      const [plan] = await tx
        .select()
        .from(membershipPlans)
        .where(eq(membershipPlans.id, id))
        .for('update')
      if (!plan) throw apiError('MEMBERSHIP_PLAN_NOT_FOUND', 404)
      if (!plan.available) return plan
      await tx.update(membershipPlans).set({ available: false }).where(eq(membershipPlans.id, id))
      await tx
        .update(membershipSubscriptions)
        .set({ autoRenew: false, reason: 'plan_retired', updatedAt: new Date() })
        .where(
          and(eq(membershipSubscriptions.planId, id), eq(membershipSubscriptions.autoRenew, true)),
        )
      await this.deps.economyAuditService.record(
        {
          actor,
          action: 'membership.retire',
          resource: { kind: 'membership_plan', id },
          metadata: { reason },
          result: 'succeeded',
        },
        tx,
      )
      return { ...plan, available: false }
    })
  }
}
