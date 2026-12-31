import { zValidator } from '@hono/zod-validator'
import { and, desc, eq, or } from 'drizzle-orm'
import type { Hono } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../bootstrap/services'
import {
  entitlements,
  orders,
  entitlementForceMajeureRequests as requests,
  settlementLines,
} from '../../db/schema'
import { apiError } from '../../lib/api-error'
import { pageQuery } from '../../lib/economy-input'
import { sessionActor } from '../../security/actor'
import { lockEconomyAccount, requireEconomyActivity } from '../../security/economy-account'
import { operatorOnly } from '../identity/authorization'
import { lockMerchant } from './merchant-policy'
import { refundPaidOrder, singleGrantOrder } from './order-funds'

const submission = z
  .object({
    reason: z.string().trim().min(1).max(4000),
    evidence: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
const decision = z
  .object({
    approved: z.boolean(),
    refundAmount: z.number().int().min(0).max(2147483647).optional(),
    note: z.string().max(2000).optional(),
  })
  .strict()
  .refine((input) => input.approved || !input.refundAmount)

export function registerShopRefundReview(h: Hono, container: AppContainer) {
  const claims = '/entitlements/:entitlementId/refund-requests'
  const params = z.object({ entitlementId: z.string().uuid() })
  // Expose progress to the buyer and the submitting merchant only. Evidence,
  // reviewer identity and internal notes stay in the administrator detail.
  h.get(claims, zValidator('param', params), zValidator('query', pageQuery), async (c) => {
    const viewer = sessionActor(c.get('actor')).userId
    const { entitlementId } = c.req.valid('param')
    const { limit, offset } = c.req.valid('query')
    const rows = await container
      .resolve('db')
      .select({
        id: requests.id,
        entitlementId: requests.entitlementId,
        status: requests.status,
        refundAmount: requests.refundAmount,
        createdAt: requests.createdAt,
        decidedAt: requests.decidedAt,
      })
      .from(requests)
      .innerJoin(entitlements, eq(entitlements.id, requests.entitlementId))
      .where(
        and(
          eq(requests.entitlementId, entitlementId),
          or(eq(requests.requesterId, viewer), eq(entitlements.userId, viewer)),
        ),
      )
      .orderBy(desc(requests.createdAt), desc(requests.id))
      .limit(limit + 1)
      .offset(offset)
    return c.json({
      items: rows.slice(0, limit),
      nextOffset: rows.length > limit ? offset + limit : null,
    })
  })
  h.post(claims, zValidator('param', params), zValidator('json', submission), async (c) => {
    const requesterId = sessionActor(c.get('actor')).userId
    const input = c.req.valid('json')
    const id = c.req.param('entitlementId')
    const request = await container.resolve('db').transaction(async (tx) => {
      const [right] = await tx
        .select()
        .from(entitlements)
        .where(eq(entitlements.id, id))
        .for('update')
      if (!right?.shopId) throw apiError('ENTITLEMENT_NOT_FOUND', 404)
      if (requesterId === right.userId) {
        await requireEconomyActivity(tx, requesterId)
        const orderId = right.renewalOrderId ?? right.orderId
        if (!orderId) throw apiError('ORDER_PAYMENT_REVIEW_REQUIRED', 409)
        await singleGrantOrder(tx, orderId)
      } else await lockMerchant(tx, c.get('actor'), right.shopId)
      if (!right.isActive || right.revokedAt || right.status !== 'active')
        throw apiError('ENTITLEMENT_NOT_ACTIVE', 409)
      const [created] = await tx
        .insert(requests)
        .values({ entitlementId: id, requesterId, ...input })
        .returning()
      if (!created) throw apiError('FORCE_MAJEURE_REQUEST_CREATE_FAILED', 500)
      await tx
        .update(entitlements)
        .set({ status: 'pending_force_majeure_review', updatedAt: new Date() })
        .where(eq(entitlements.id, id))
      return created
    })
    return c.json(
      {
        id: request.id,
        entitlementId: request.entitlementId,
        requesterId: request.requesterId,
        status: request.status,
        createdAt: request.createdAt,
      },
      201,
    )
  })

  h.post(
    '/entitlement-review/:requestId/decision',
    operatorOnly(container),
    zValidator('json', decision),
    async (c) => {
      const reviewerId = c.get('user').userId
      const actor = c.get('actor')
      const { approved, refundAmount = 0, note } = c.req.valid('json')
      const result = await container.resolve('db').transaction(async (tx) => {
        const [request] = await tx
          .select()
          .from(requests)
          .where(eq(requests.id, c.req.param('requestId')))
          .for('update')
        if (!request) throw apiError('FORCE_MAJEURE_REQUEST_NOT_FOUND', 404)
        if (request.decidedAt || !['submitted', 'under_review'].includes(request.status))
          throw apiError('REFUND_ALREADY_DECIDED', 409)
        const [right] = await tx
          .select()
          .from(entitlements)
          .where(eq(entitlements.id, request.entitlementId))
          .for('update')
        if (!right?.isActive || right.status !== 'pending_force_majeure_review')
          throw apiError('ENTITLEMENT_NOT_IN_REVIEW', 409)
        if (reviewerId === request.requesterId || reviewerId === right.userId)
          throw apiError('INDEPENDENT_REVIEW_REQUIRED', 403)
        const orderId = right.renewalOrderId ?? right.orderId
        await lockEconomyAccount(tx, right.userId, actor)
        if (orderId) {
          const [beneficiary] = await tx
            .select({ id: settlementLines.id })
            .from(settlementLines)
            .where(
              and(
                eq(settlementLines.sourceType, 'order'),
                eq(settlementLines.sourceId, orderId),
                eq(settlementLines.sellerUserId, reviewerId),
              ),
            )
            .for('share')
          if (beneficiary) throw apiError('INDEPENDENT_REVIEW_REQUIRED', 403)
        }
        if (approved && request.requesterId === right.userId && !refundAmount)
          throw apiError('BUYER_REFUND_AMOUNT_REQUIRED', 409)
        if (approved && refundAmount) {
          if (!orderId) throw apiError('ORDER_PAYMENT_REVIEW_REQUIRED', 409)
          const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).for('update')
          if (!order || order.buyerId !== right.userId || order.shopId !== right.shopId)
            throw apiError('ORDER_PAYMENT_REVIEW_REQUIRED', 409)
          await singleGrantOrder(tx, order.id)
          await container.resolve('economyPolicyService').authorize(
            {
              actor,
              action: 'wallet.refund',
              resource: { kind: 'entitlement', id: right.id },
              scope: { kind: 'wallet', id: right.userId },
              dataClass: 'financial',
              targetUserId: right.userId,
            },
            tx,
          )
          await refundPaidOrder(tx, container.cradle, order, refundAmount, 'force_majeure_refund')
        }
        const now = new Date()
        await tx
          .update(entitlements)
          .set(
            approved
              ? {
                  isActive: false,
                  status: 'revoked',
                  revokedAt: now,
                  revocationReason: 'force_majeure_platform_decision',
                  nextRenewalAt: null,
                  updatedAt: now,
                }
              : { status: 'active', updatedAt: now },
          )
          .where(eq(entitlements.id, right.id))
        const [updated] = await tx
          .update(requests)
          .set({
            reviewerId,
            status: approved ? 'entitlement_revoked' : 'rejected',
            refundAmount,
            platformDecision: { approved, note },
            decidedAt: now,
            updatedAt: now,
          })
          .where(eq(requests.id, request.id))
          .returning()
        await container.resolve('economyAuditService').record(
          {
            actor,
            action: refundAmount ? 'wallet.refund' : 'entitlement.review',
            resource: { kind: 'entitlement', id: right.id },
            scope: { kind: 'wallet', id: right.userId },
            request: { forceMajeureRequestId: request.id, approved },
            result: 'succeeded',
            metadata: { refundAmount, orderId },
          },
          tx,
        )
        return updated!
      })
      return c.json(result)
    },
  )
}
