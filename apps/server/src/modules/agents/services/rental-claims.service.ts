import { and, asc, eq, isNull, isNotNull, sql } from 'drizzle-orm'
import type { Database, DatabaseTransaction } from '../../../db'
import {
  rentalContracts as leases,
  rentalViolations as claims,
  rentalClaimReviews as reviews,
} from '../../../db/schema'
import { apiError } from '../../../lib/api-error'
import { sessionActor, type Actor } from '../../../security/actor'
import { lockEconomyAccount } from '../../../security/economy-account'
import type { EconomyAuditService } from '../../billing/services/economy-audit.service'
import type { EconomyIdempotencyService } from '../../billing/services/economy-idempotency.service'
import type { LedgerService } from '../../billing/services/ledger.service'
import type { RentalService } from './rental.service'

type Review = {
  decision: 'confirmed' | 'dismissed'
  expectedAmount: number
  reason: string
  idempotencyKey: string
}

export class RentalClaimsService {
  constructor(
    private deps: {
      db: Database
      rentalService: RentalService
      ledgerService: LedgerService
      economyAuditService: EconomyAuditService
      economyIdempotencyService: EconomyIdempotencyService
    },
  ) {}

  async list(actor: Actor, query: { limit: number; offset: number; view: 'pending' | 'resolved' }) {
    const operator = sessionActor(actor)
    return this.deps.db.transaction(async (tx) => {
      await lockEconomyAccount(tx, operator.userId, actor)
      const rows = await tx
        .select({
          id: claims.id,
          contractId: claims.contractId,
          contractNo: leases.contractNo,
          contractStatus: leases.status,
          ownerId: leases.ownerId,
          tenantId: leases.tenantId,
          reporterId: claims.reporterId,
          violatorId: claims.violatorId,
          violationType: claims.violationType,
          description: claims.description,
          penaltyAmount: claims.penaltyAmount,
          createdAt: claims.createdAt,
          isPenaltyPaid: claims.isPenaltyPaid,
          resolvedAt: claims.resolvedAt,
          review: reviews,
        })
        .from(claims)
        .innerJoin(leases, eq(claims.contractId, leases.id))
        .leftJoin(reviews, eq(reviews.claimId, claims.id))
        .where(query.view === 'pending' ? isNull(claims.resolvedAt) : isNotNull(claims.resolvedAt))
        .orderBy(asc(claims.createdAt), asc(claims.id))
        .limit(query.limit + 1)
        .offset(query.offset)
      return {
        items: rows.slice(0, query.limit),
        nextOffset: rows.length > query.limit ? query.offset + query.limit : null,
      }
    })
  }

  async decide(actor: Actor, claimId: string, input: Review) {
    const operator = sessionActor(actor)
    return this.deps.db.transaction(async (tx) => {
      await lockEconomyAccount(tx, operator.userId, actor)
      const [row] = await tx
        .select({
          report: claims,
          owner: leases.ownerId,
          tenant: leases.tenantId,
          deposit: leases.depositAmount,
        })
        .from(claims)
        .innerJoin(leases, eq(leases.id, claims.contractId))
        .where(eq(claims.id, claimId))
        .for('update')
      if (!row) throw apiError('RENTAL_CLAIM_NOT_FOUND', 404)
      const { report, owner, tenant, deposit } = row
      if ([tenant, owner, report.violatorId, report.reporterId].includes(operator.userId))
        throw apiError('INDEPENDENT_REVIEW_REQUIRED', 403)
      const action = 'rental.claim.review'
      const { idempotencyKey, ...decision } = input
      const request = { claimId, ...decision }
      await this.deps.economyIdempotencyService.once(
        tx,
        { actorUserId: operator.userId, action, key: idempotencyKey, request },
        async () => {
          if (report.resolvedAt || report.isPenaltyPaid)
            throw apiError('RENTAL_CLAIM_RESOLVED', 409)
          // Existing contracts only define compensation for a confirmed
          // owner-use complaint by the tenant. No arbitrary operator amount.
          const eligible =
            report.violationType === 'owner_self_use' &&
            report.violatorId === owner &&
            report.reporterId === tenant &&
            owner !== tenant &&
            report.penaltyAmount === deposit
          if (!report.reporterId && decision.decision === 'confirmed')
            throw apiError('RENTAL_CLAIM_LEGACY', 409)
          const amount = decision.decision === 'confirmed' && eligible ? deposit : 0
          if (decision.expectedAmount !== amount) throw apiError('RENTAL_PENALTY_CHANGED', 409)
          await this.deps.rentalService.closeAfterReview(tx, report.contractId)
          if (amount > 0) await this.compensate(tx, claimId, owner, tenant, amount)
          await tx.insert(reviews).values({
            claimId,
            decision: decision.decision,
            reason: decision.reason,
            paidAmount: amount,
            reviewerId: operator.userId,
          })
          await tx
            .update(claims)
            .set({ resolvedAt: sql`clock_timestamp()`, isPenaltyPaid: amount > 0 })
            .where(and(eq(claims.id, claimId), isNull(claims.resolvedAt)))
          await this.deps.economyAuditService.record(
            {
              actor,
              action,
              request,
              idempotencyKey,
              result: 'succeeded',
              resource: { kind: 'rental_claim', id: claimId },
              scope: { kind: 'rental-contract', id: report.contractId },
              metadata: { decision: decision.decision, paidAmount: amount, owner, tenant },
            },
            tx,
          )
          return claimId
        },
      )
      const [saved] = await tx.select().from(reviews).where(eq(reviews.claimId, claimId))
      if (!saved) throw apiError('RENTAL_REVIEW_UNAVAILABLE', 409)
      return saved
    })
  }

  private async compensate(
    tx: DatabaseTransaction,
    claimId: string,
    owner: string,
    tenant: string,
    amount: number,
  ) {
    const transfer = { amount, referenceId: claimId, referenceType: 'rental_penalty' }
    await this.deps.ledgerService.debit(
      { ...transfer, userId: owner, type: 'purchase', note: '租赁违约金（审核通过）' },
      tx,
    )
    await this.deps.ledgerService.credit(
      { ...transfer, userId: tenant, type: 'refund', note: '租赁违约赔偿（审核通过）' },
      tx,
    )
  }
}
