import { and, desc, eq, sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import {
  commerceFulfillmentJobs as jobs,
  commerceDeliverables,
  commerceFulfillmentRecords as receipts,
  orders,
} from '../../../db/schema'
import { apiError } from '../../../lib/api-error'
import { type Actor, sessionActor } from '../../../security/actor'
import { lockEconomyAccount } from '../../../security/economy-account'
import type { EconomyAuditService } from '../../billing/services/economy-audit.service'
import type { EconomyIdempotencyService } from '../../billing/services/economy-idempotency.service'
import type { ShopScopeService } from './shop-scope.service'

type Page = { limit: number; offset: number }
type Job = typeof jobs.$inferSelect
const fields = {
  id: jobs.id,
  orderId: jobs.orderId,
  entitlementId: jobs.entitlementId,
  deliverableId: jobs.deliverableId,
  status: jobs.status,
  attempts: jobs.attempts,
  nextRunAt: jobs.nextRunAt,
  lastErrorCode: jobs.lastErrorCode,
  createdAt: jobs.createdAt,
  updatedAt: jobs.updatedAt,
  managed: sql<boolean>`coalesce(${jobs.metadata}->>'deliveryVersion'='1',false)`,
}

// The receipt is immutable evidence of a send. A refund can still invalidate
// its access grant. Neither a job ID nor a receipt authorizes a download.
export class DeliveryOperationsService {
  constructor(
    private deps: {
      db: Database
      economyAuditService: EconomyAuditService
      economyIdempotencyService: EconomyIdempotencyService
      shopScopeService: ShopScopeService
    },
  ) {}

  async forOrder(userId: string, orderId: string, page: Page) {
    const [order] = await this.deps.db
      .select({ buyerId: orders.buyerId, shopId: orders.shopId })
      .from(orders)
      .where(eq(orders.id, orderId))
    if (!order) throw apiError('ORDER_NOT_FOUND', 404)
    if (order.buyerId !== userId)
      await this.deps.shopScopeService.requireShopManager(order.shopId, userId)
    return this.list({ ...page, orderId })
  }

  async list(input: Page & { orderId?: string; status?: Job['status'] }) {
    const { limit, offset, orderId, status } = input
    const rows = await this.deps.db
      .select({
        ...fields,
        kind: commerceDeliverables.kind,
        resultType: receipts.resultType,
        resultId: receipts.resultId,
        deliveredAt: receipts.createdAt,
      })
      .from(jobs)
      .leftJoin(commerceDeliverables, eq(jobs.deliverableId, commerceDeliverables.id))
      .leftJoin(
        receipts,
        and(
          eq(receipts.jobId, jobs.id),
          eq(receipts.orderId, jobs.orderId),
          eq(receipts.recipientUserId, jobs.buyerId),
          eq(receipts.status, 'succeeded'),
        ),
      )
      .where(
        and(
          orderId ? eq(jobs.orderId, orderId) : undefined,
          status ? eq(jobs.status, status) : undefined,
        ),
      )
      .orderBy(desc(jobs.createdAt), desc(jobs.id))
      .offset(offset)
      .limit(limit + 1)
    return { items: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null }
  }

  async retry(actor: Actor, jobId: string, input: { reason: string; idempotencyKey: string }) {
    const { userId } = sessionActor(actor)
    return this.deps.db.transaction(async (tx) => {
      await lockEconomyAccount(tx, userId, actor)
      const request = { jobId, reason: input.reason }
      const action = 'commerce.delivery.retry'
      const id = await this.deps.economyIdempotencyService.once(
        tx,
        {
          actorUserId: userId,
          action,
          key: input.idempotencyKey,
          request,
        },
        async () => {
          const [job] = await tx.select().from(jobs).where(eq(jobs.id, jobId)).for('update')
          if (!job) throw apiError('DELIVERY_NOT_FOUND', 404)
          if (job.metadata?.deliveryVersion !== 1 || job.status !== 'failed')
            throw apiError('DELIVERY_NOT_RETRYABLE', 409)
          await tx
            .update(jobs)
            .set({
              status: 'pending',
              attempts: 0,
              lastErrorCode: null,
              nextRunAt: null,
              updatedAt: new Date(),
            })
            .where(eq(jobs.id, job.id))
          await this.deps.economyAuditService.record(
            {
              actor,
              action,
              resource: { kind: 'delivery', id: jobId },
              scope: { kind: 'order', id: job.orderId },
              result: 'succeeded',
              idempotencyKey: input.idempotencyKey,
              request,
              metadata: {
                reason: input.reason,
                previousError: job.lastErrorCode,
                previousAttempts: job.attempts,
              },
            },
            tx,
          )
          return job.id
        },
      )
      const [row] = await tx.select(fields).from(jobs).where(eq(jobs.id, id))
      if (!row) throw apiError('DELIVERY_NOT_FOUND', 404)
      return row
    })
  }
}
