import type { CommunityAssetService } from '../../community/services/community-asset.service'
import { needsExternalReview } from '../grant-policy'
import { refundPaidOrder, singleGrantOrder } from '../order-funds'
import { eq } from 'drizzle-orm'
import type { Database } from '../../../db'
import { entitlements, orders } from '../../../db/schema'
import { apiError } from '../../../lib/api-error'
import type { Actor } from '../../../security/actor'
import type { EconomyAuditService } from '../../billing/services/economy-audit.service'
import type { EconomyPolicyService } from '../../billing/services/economy-policy.service'
import type { LedgerService } from '../../billing/services/ledger.service'
import type { SettlementService } from '../../billing/services/settlement.service'

function startOfUtcDay(date: Date) {
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
}

export function refundByNaturalDay(input: {
  paidAmount: number
  startsAt: Date
  expiresAt: Date
  now: Date
}) {
  const start = startOfUtcDay(input.startsAt)
  const end = startOfUtcDay(input.expiresAt)
  const now = startOfUtcDay(input.now)
  const totalDays = Math.max(Math.ceil((end - start) / 86_400_000), 1)
  const remainingDays = Math.max(Math.ceil((end - now) / 86_400_000), 0)
  return Math.floor((input.paidAmount * Math.min(remainingDays, totalDays)) / totalDays)
}

export class EntitlementCancellationService {
  constructor(
    private deps: {
      db: Database
      communityAssetService: CommunityAssetService
      ledgerService: LedgerService
      economyPolicyService: EconomyPolicyService
      economyAuditService: EconomyAuditService
      settlementService: SettlementService
    },
  ) {}

  async cancel(input: {
    actorUserId: string
    entitlementId: string
    reason?: string
    actor: Actor
  }) {
    const actor = input.actor
    return this.deps.db.transaction(async (tx) => {
      const [entitlement] = await tx
        .select()
        .from(entitlements)
        .where(eq(entitlements.id, input.entitlementId))
        .for('update')
      if (!entitlement) throw apiError('ENTITLEMENT_NOT_FOUND', 404)
      if (entitlement.userId !== input.actorUserId) {
        throw apiError('ENTITLEMENT_OWNER_MISMATCH', 403)
      }
      if (!entitlement.isActive && entitlement.status === 'cancelled') {
        return { entitlement, refundAmount: 0, alreadyCancelled: true }
      }
      if (!entitlement.isActive || entitlement.status !== 'active') {
        throw apiError('ENTITLEMENT_NOT_ACTIVE', 400)
      }

      const orderId = entitlement.renewalOrderId ?? entitlement.orderId
      const [order] = orderId
        ? await tx.select().from(orders).where(eq(orders.id, orderId)).for('update')
        : []
      const paidAmount =
        order?.paidAt && order.buyerId === entitlement.userId && order.status !== 'refunded'
          ? order.totalAmount
          : 0
      const refundAmount =
        entitlement.expiresAt && paidAmount > 0
          ? refundByNaturalDay({
              paidAmount,
              startsAt: entitlement.startsAt,
              expiresAt: entitlement.expiresAt,
              now: new Date(),
            })
          : 0

      // A paid perpetual right has no prorating basis. Keep access until the
      // owner explicitly opens review rather than dropping it for zero credit.
      if (orderId && !entitlement.expiresAt) throw apiError('ORDER_REFUND_REVIEW_REQUIRED', 409)
      if (refundAmount > 0 && needsExternalReview(entitlement))
        throw apiError('ORDER_REFUND_REVIEW_REQUIRED', 409)

      const [cancelled] = await tx
        .update(entitlements)
        .set({
          status: 'cancelled',
          isActive: false,
          cancelledAt: new Date(),
          nextRenewalAt: null,
          cancelReason: input.reason ?? 'user_cancelled',
          updatedAt: new Date(),
        })
        .where(eq(entitlements.id, entitlement.id))
        .returning()
      if (refundAmount > 0) {
        await this.deps.economyPolicyService.authorize({
          actor,
          action: 'wallet.refund',
          resource: { kind: 'entitlement', id: entitlement.id },
          scope: { kind: 'wallet', id: entitlement.userId },
          dataClass: 'financial',
          targetUserId: entitlement.userId,
        })
        if (!order || order.shopId !== entitlement.shopId)
          throw apiError('ORDER_PAYMENT_REVIEW_REQUIRED', 409)
        await singleGrantOrder(tx, order.id)
        await refundPaidOrder(tx, this.deps, order, refundAmount, 'entitlement_refund')
        await this.deps.economyAuditService.record(
          {
            actor,
            action: 'wallet.refund',
            resource: { kind: 'entitlement', id: entitlement.id },
            scope: { kind: 'wallet', id: entitlement.userId },
            request: { reason: input.reason },
            result: 'succeeded',
            metadata: { refundAmount, orderId },
          },
          tx,
        )
      }

      return { entitlement: cancelled, refundAmount }
    })
  }

  async cancelRenewal(input: {
    actorUserId: string
    entitlementId: string
    reason?: string
    actor: Actor
  }) {
    const actor = input.actor
    return this.deps.db.transaction(async (tx) => {
      const [entitlement] = await tx
        .select()
        .from(entitlements)
        .where(eq(entitlements.id, input.entitlementId))
        .for('update')
      if (!entitlement) throw apiError('ENTITLEMENT_NOT_FOUND', 404)
      if (entitlement.userId !== input.actorUserId) {
        throw apiError('ENTITLEMENT_OWNER_MISMATCH', 403)
      }
      if (!entitlement.isActive || entitlement.status !== 'active') {
        throw apiError('ENTITLEMENT_NOT_ACTIVE', 400)
      }
      if (!entitlement.nextRenewalAt) {
        return { entitlement, refundAmount: 0, renewalCancelled: true, alreadyCancelled: true }
      }

      await this.deps.economyPolicyService.authorize({
        actor,
        action: 'entitlement.cancel_renewal',
        resource: { kind: 'entitlement', id: entitlement.id },
        scope: { kind: 'wallet', id: entitlement.userId },
        dataClass: 'financial',
        targetUserId: entitlement.userId,
      })

      const [cancelled] = await tx
        .update(entitlements)
        .set({
          nextRenewalAt: null,
          cancelReason: input.reason ?? 'cancel_renewal',
          metadata: {
            ...entitlement.metadata,
            autoRenew: false,
            renewalCancelledAt: new Date().toISOString(),
            renewalCancelReason: input.reason ?? 'cancel_renewal',
          },
          updatedAt: new Date(),
        })
        .where(eq(entitlements.id, entitlement.id))
        .returning()

      await this.deps.economyAuditService.record(
        {
          actor,
          action: 'entitlement.cancel_renewal',
          resource: { kind: 'entitlement', id: entitlement.id },
          scope: { kind: 'wallet', id: entitlement.userId },
          request: { reason: input.reason },
          result: 'succeeded',
          metadata: {
            productId: entitlement.productId,
            previousNextRenewalAt: entitlement.nextRenewalAt,
          },
        },
        tx,
      )

      return { entitlement: cancelled, refundAmount: 0, renewalCancelled: true }
    })
  }
}
