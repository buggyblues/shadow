import { and, asc, desc, eq, inArray, notInArray, sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import {
  entitlementForceMajeureRequests as requests,
  entitlements,
  orders,
  settlementLines,
} from '../../../db/schema'
import { apiError } from '../../../lib/api-error'

const summary = {
  id: requests.id,
  entitlementId: requests.entitlementId,
  requesterId: requests.requesterId,
  reviewerId: requests.reviewerId,
  reason: requests.reason,
  createdAt: requests.createdAt,
  decidedAt: requests.decidedAt,
  status: requests.status,
  refundAmount: requests.refundAmount,
  shopId: entitlements.shopId,
  buyerId: entitlements.userId,
  resourceType: entitlements.resourceType,
  resourceId: entitlements.resourceId,
  capability: entitlements.capability,
  orderId: orders.id,
  orderStatus: orders.status,
  amount: orders.totalAmount,
  sellerId: settlementLines.sellerUserId,
}
const orderId = sql`coalesce(${entitlements.renewalOrderId},${entitlements.orderId})`
const pending: Array<typeof requests.$inferSelect.status> = ['submitted', 'under_review']

export class RefundQueueService {
  constructor(private deps: { db: Database }) {}

  private select(detail: boolean) {
    return this.deps.db
      .select({
        ...summary,
        ...(detail
          ? {
              evidence: requests.evidence,
              note: sql<string | null>`${requests.platformDecision}->>'note'`,
            }
          : {}),
      })
      .from(requests)
      .innerJoin(entitlements, eq(entitlements.id, requests.entitlementId))
      .leftJoin(orders, eq(orders.id, orderId))
      .leftJoin(
        settlementLines,
        and(
          eq(settlementLines.sourceType, 'order'),
          eq(settlementLines.sourceId, sql`${orders.id}::text`),
        ),
      )
  }

  async list(input: {
    status: 'pending' | 'closed'
    shopId?: string
    userId?: string
    limit: number
    offset: number
  }) {
    const active = input.status === 'pending'
    const sort = active ? asc : desc
    const items = await this.select(false)
      .where(
        and(
          active ? inArray(requests.status, pending) : notInArray(requests.status, pending),
          input.shopId ? eq(entitlements.shopId, input.shopId) : undefined,
          input.userId ? eq(entitlements.userId, input.userId) : undefined,
        ),
      )
      .orderBy(sort(requests.createdAt), sort(requests.id))
      .limit(input.limit)
      .offset(input.offset)
    return { items }
  }

  async read(id: string) {
    const [row] = await this.select(true).where(eq(requests.id, id))
    if (!row) throw apiError('FORCE_MAJEURE_REQUEST_NOT_FOUND', 404)
    return row
  }
}
