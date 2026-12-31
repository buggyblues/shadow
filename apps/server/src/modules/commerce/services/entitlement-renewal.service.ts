import { requireEconomyActivity } from '../../../security/economy-account'
import { and, eq, ne } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import type { Database } from '../../../db'
import {
  commerceOffers,
  entitlements,
  entitlementPeriods,
  orders,
  orderItems,
  products,
  settlementLines,
  shops,
} from '../../../db/schema'
import { apiError } from '../../../lib/api-error'
import type { EconomyAuditService } from '../../billing/services/economy-audit.service'
import type { EntitlementService } from './entitlement.service'
import type { LedgerService } from '../../billing/services/ledger.service'
import type { SettlementService } from '../../billing/services/settlement.service'

import { isActiveWindow } from './commerce-offer.service'
import { sellerForShop } from '../merchant-policy'
import { requireGrantIssuer, preventsRepurchase } from '../grant-policy'
type Due = typeof entitlements.$inferSelect
type Tx = Parameters<Parameters<Database['transaction']>[0]>[0]

export class EntitlementRenewalService {
  constructor(
    private deps: {
      db: Database
      entitlementService: EntitlementService
      ledgerService: LedgerService
      settlementService: SettlementService
      economyAuditService: EconomyAuditService
    },
  ) {}

  async processDueRenewals(limit = 100) {
    const due = await this.deps.entitlementService.getDueRenewals(new Date(), limit)
    const results: Array<{ entitlementId: string; success: boolean; error?: string }> = []
    for (const item of due) {
      try {
        const result = await this.renew(item)
        if (result) results.push({ entitlementId: item.id, ...result })
      } catch (err) {
        // Infrastructure failures roll back and remain eligible for retry.
        results.push({
          entitlementId: item.id,
          success: false,
          error: (err as { code?: string }).code ?? 'RENEWAL_FAILED',
        })
      }
    }
    return results
  }

  async renew(candidate: Pick<Due, 'id' | 'nextRenewalAt'>) {
    return this.deps.db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(entitlements)
        .where(eq(entitlements.id, candidate.id))
        .for('update')
      if (
        !row?.isActive ||
        row.status !== 'active' ||
        row.cancelledAt ||
        row.revokedAt ||
        row.startsAt > new Date() ||
        !row.nextRenewalAt ||
        row.nextRenewalAt.getTime() !== candidate.nextRenewalAt?.getTime() ||
        row.nextRenewalAt > new Date() ||
        (row.expiresAt !== null && row.expiresAt > new Date())
      )
        return null
      try {
        // A savepoint lets us record a business failure without ever leaving
        // an unpaid order, shortened entitlement, or partial seller balance.
        await tx.transaction((nested) => this.charge(nested, row))
        return { success: true }
      } catch (err) {
        const e = err as { code?: string; status?: number }
        if (!e.status || e.status >= 500) throw err
        await tx
          .update(entitlements)
          .set({
            status: 'renewal_failed',
            isActive: false,
            nextRenewalAt: null,
            updatedAt: new Date(),
          })
          .where(eq(entitlements.id, row.id))
        const error = e.code ?? 'RENEWAL_FAILED'
        await this.deps.economyAuditService.record(
          {
            actor: {
              kind: 'system',
              service: 'entitlement-renewal',
              capabilities: ['economy:purchase:write'],
            },
            action: 'entitlement.renew',
            resource: { kind: 'entitlement', id: row.id },
            scope: { kind: 'shop', id: row.shopId },
            result: 'failed',
            errorCode: error,
          },
          tx,
        )
        return { success: false, error }
      }
    })
  }

  private async charge(tx: Tx, row: Due) {
    await requireEconomyActivity(tx, row.userId)
    if (!row.productId || !row.shopId || !row.orderId || !row.expiresAt || !row.offerId)
      throw apiError('ENTITLEMENT_NOT_RENEWABLE')
    const [product] = await tx
      .select()
      .from(products)
      .where(eq(products.id, row.productId))
      .for('share')
    const [shop] = await tx.select().from(shops).where(eq(shops.id, row.shopId)).for('share')
    if (
      !product ||
      product.shopId !== shop?.id ||
      shop.status !== 'active' ||
      product.status !== 'active' ||
      product.type !== 'entitlement' ||
      product.billingMode !== 'subscription'
    )
      throw apiError('PRODUCT_NOT_SUBSCRIPTION_ENTITLEMENT')
    // A charge is valid only for the retained merchant and a unique subscription.
    // Earlier database versions allowed an expired due row and a manual purchase to coexist.
    const [conflict] = await tx
      .select({ id: entitlements.id })
      .from(entitlements)
      .where(
        and(
          eq(entitlements.userId, row.userId),
          eq(entitlements.productId, row.productId),
          ne(entitlements.id, row.id),
          preventsRepurchase(),
        ),
      )
      .limit(1)
    if (conflict) throw apiError('SUBSCRIPTION_CONFLICT', 409)
    await requireGrantIssuer(tx, row.shopId, row)
    if (row.offerId) {
      const [offer] = await tx
        .select()
        .from(commerceOffers)
        .where(eq(commerceOffers.id, row.offerId))
        .for('share')
      if (
        offer?.status !== 'active' ||
        offer.productId !== product.id ||
        offer.shopId !== shop.id ||
        !isActiveWindow(offer)
      )
        throw apiError('COMMERCE_OFFER_NOT_ACTIVE')
    }
    // Renew the price and term accepted at checkout. A missing legacy
    // consent snapshot requires a new purchase, never an inferred charge.
    const price = row.metadata?.paidAmount
    const seconds = row.metadata?.renewalPeriodSeconds
    if (
      row.metadata?.autoRenew !== true ||
      typeof price !== 'number' ||
      !Number.isSafeInteger(price) ||
      price <= 0 ||
      typeof seconds !== 'number' ||
      !Number.isSafeInteger(seconds) ||
      seconds <= 0 ||
      seconds > 315576000
    )
      throw apiError('RENEWAL_CONSENT_REQUIRED')
    const seller = await sellerForShop(tx, shop)
    await requireEconomyActivity(tx, seller)
    const original = await tx
      .select({ id: settlementLines.id })
      .from(settlementLines)
      .innerJoin(orders, eq(orders.id, row.orderId))
      .innerJoin(entitlementPeriods, eq(entitlementPeriods.orderId, orders.id))
      .where(
        and(
          eq(settlementLines.sourceType, 'order'),
          eq(settlementLines.sourceId, row.orderId),
          eq(settlementLines.sellerUserId, seller),
          eq(settlementLines.shopId, shop.id),
          eq(settlementLines.grossAmount, price),
          ne(settlementLines.status, 'reversed'),
          eq(orders.buyerId, row.userId),
          eq(orders.shopId, shop.id),
          eq(orders.status, 'completed'),
          eq(entitlementPeriods.kind, 'purchase'),
          eq(entitlementPeriods.paidAmount, price),
          eq(entitlementPeriods.entitlementId, row.id),
        ),
      )
      .limit(2)
      .for('share')
    if (original.length !== 1) throw apiError('RENEWAL_PAYMENT_REVIEW_REQUIRED', 409)
    const startsAt = new Date()
    const expiresAt = new Date(startsAt.getTime() + seconds * 1000)
    const [order] = await tx
      .insert(orders)
      .values({
        orderNo: 'SH' + nanoid(22),
        shopId: row.shopId,
        buyerId: row.userId,
        totalAmount: price,
        status: 'completed',
        paidAt: startsAt,
        completedAt: startsAt,
      })
      .returning()
    if (!order) throw apiError('RENEWAL_ORDER_CREATE_FAILED', 500)
    await this.deps.ledgerService.debit(
      {
        userId: row.userId,
        amount: price,
        type: 'purchase',
        referenceId: order.id,
        referenceType: 'order',
        note: '自动续费 - ' + product.name,
      },
      tx,
    )
    await tx.insert(orderItems).values({
      orderId: order.id,
      productId: product.id,
      productName: product.name,
      price,
      quantity: 1,
    })
    await this.deps.settlementService.createLine(
      {
        sellerUserId: seller,
        shopId: row.shopId,
        sourceType: 'order',
        sourceId: order.id,
        grossAmount: price,
      },
      tx,
    )
    await tx.insert(entitlementPeriods).values({
      orderId: order.id,
      entitlementId: row.id,
      kind: 'renewal',
      paidAt: startsAt,
      paidAmount: price,
      startsAt,
      expiresAt,
    })
    await tx
      .update(entitlements)
      .set({
        startsAt,
        expiresAt,
        nextRenewalAt: expiresAt,
        renewalOrderId: order.id,
        updatedAt: new Date(),
      })
      .where(eq(entitlements.id, row.id))
    await this.deps.economyAuditService.record(
      {
        actor: {
          kind: 'system',
          service: 'entitlement-renewal',
          capabilities: ['economy:purchase:write'],
        },
        action: 'entitlement.renew',
        resource: { kind: 'order', id: order.id },
        scope: { kind: 'entitlement', id: row.id },
        result: 'succeeded',
        metadata: { price },
      },
      tx,
    )
  }
}
