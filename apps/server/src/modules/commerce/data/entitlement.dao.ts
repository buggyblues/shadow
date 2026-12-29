import { and, desc, eq, inArray, isNull, lte, sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import {
  commerceFulfillmentJobs,
  commerceOffers,
  entitlementPeriods,
  entitlements,
  orders,
  products,
  shopFiles,
  shops,
  users,
  wallets,
  walletTransactions,
  workspaceNodes,
} from '../../../db/schema'
import {
  activeGrant,
  authorizedGrant,
  availableForRedemption,
  belongsToOrder,
} from '../grant-policy'

type DbLike = Database | Parameters<Parameters<Database['transaction']>[0]>[0]

// SQL expressions avoid nulling the entire projection on a missing workspace join.
const paidFile = {
  id: sql<string>`coalesce(${shopFiles.id},${workspaceNodes.id})`,
  name: sql<string>`coalesce(${shopFiles.filename},${workspaceNodes.name})`,
  mime: sql<string | null>`${workspaceNodes.mime}`,
  sizeBytes: sql<number | null>`coalesce(${shopFiles.size},${workspaceNodes.sizeBytes})`.mapWith(
    Number,
  ),
  previewUrl: sql<string | null>`${workspaceNodes.previewUrl}`,
}
const deliveryFile = and(
  eq(entitlements.resourceType, 'shop_file'),
  eq(entitlements.shopId, shopFiles.shopId),
  eq(shopFiles.purpose, 'delivery'),
  sql`${entitlements.resourceId} = ${shopFiles.id}::text`,
)

export class EntitlementDao {
  constructor(private deps: { db: Database }) {}
  private get db() {
    return this.deps.db
  }

  async findActiveByUser(userId: string, serverId: string) {
    return this.db
      .select()
      .from(entitlements)
      .where(
        and(
          eq(entitlements.userId, userId),
          eq(entitlements.serverId, serverId),
          authorizedGrant(),
          activeGrant(),
        ),
      )
  }

  async findIssuedGrant(id: string) {
    const [row] = await this.db
      .select()
      .from(entitlements)
      .where(and(eq(entitlements.id, id), authorizedGrant()))
      .limit(1)
    return row ?? null
  }

  async recordProvisioning(id: string, provisioning: object, active: boolean) {
    const [row] = await this.db
      .update(entitlements)
      .set({
        metadata: sql`coalesce(${entitlements.metadata},'{}'::jsonb) || ${JSON.stringify({ provisioning })}::jsonb`,
        updatedAt: new Date(),
      })
      .where(and(eq(entitlements.id, id), authorizedGrant(), sql`(${activeGrant()}) = ${active}`))
      .returning()
    return row ?? null
  }
  async findById(id: string) {
    const r = await this.db.select().from(entitlements).where(eq(entitlements.id, id)).limit(1)
    return r[0] ?? null
  }

  async findByUser(userId: string) {
    return this.db.select().from(entitlements).where(eq(entitlements.userId, userId))
  }

  async findByUserWithDetails(userId: string) {
    const rows = await this.db
      .select({
        entitlement: entitlements,
        usable: sql<boolean>`(${activeGrant()}) and (${authorizedGrant()})`,
        shop: {
          id: shops.id,
          scopeKind: shops.scopeKind,
          serverId: shops.serverId,
          ownerUserId: shops.ownerUserId,
          name: shops.name,
          logoUrl: shops.logoUrl,
        },
        product: {
          id: products.id,
          shopId: products.shopId,
          name: products.name,
          summary: products.summary,
          type: products.type,
          basePrice: products.basePrice,
          currency: products.currency,
          billingMode: products.billingMode,
          tags: products.tags,
          entitlementConfig: products.entitlementConfig,
        },
        offer: {
          id: commerceOffers.id,
          shopId: commerceOffers.shopId,
          productId: commerceOffers.productId,
          priceOverride: commerceOffers.priceOverride,
          currency: commerceOffers.currency,
          status: commerceOffers.status,
        },
        paidFile,
        order: {
          id: orders.id,
          orderNo: orders.orderNo,
          shopId: orders.shopId,
          buyerId: orders.buyerId,
          status: orders.status,
          totalAmount: orders.totalAmount,
          buyerNote: orders.buyerNote,
          sellerNote: orders.sellerNote,
          paidAt: orders.paidAt,
          shippedAt: orders.shippedAt,
          completedAt: orders.completedAt,
          cancelledAt: orders.cancelledAt,
          createdAt: orders.createdAt,
          updatedAt: orders.updatedAt,
        },
      })
      .from(entitlements)
      .leftJoin(shops, eq(entitlements.shopId, shops.id))
      .leftJoin(products, eq(entitlements.productId, products.id))
      .leftJoin(commerceOffers, eq(entitlements.offerId, commerceOffers.id))
      .leftJoin(orders, eq(entitlements.orderId, orders.id))
      .leftJoin(shopFiles, deliveryFile)
      .leftJoin(
        workspaceNodes,
        and(
          eq(entitlements.resourceType, 'workspace_file'),
          authorizedGrant(),
          sql`${entitlements.resourceId} = ${workspaceNodes.id}::text`,
        ),
      )
      .where(eq(entitlements.userId, userId))
      .orderBy(desc(entitlements.createdAt))

    return rows.map((row) => ({
      ...row.entitlement,
      usable: row.usable,
      shop: row.shop?.id ? row.shop : null,
      product: row.product?.id ? row.product : null,
      offer: row.offer?.id ? row.offer : null,
      paidFile: row.paidFile?.id ? row.paidFile : null,
      order: row.order?.id ? row.order : null,
    }))
  }

  async findByIdWithDetails(id: string, matchedOrderId?: string) {
    const rows = await this.db
      .select({
        entitlement: entitlements,
        usable: sql<boolean>`(${activeGrant()}) and (${authorizedGrant()})`,
        shop: {
          id: shops.id,
          scopeKind: shops.scopeKind,
          serverId: shops.serverId,
          ownerUserId: shops.ownerUserId,
          name: shops.name,
          logoUrl: shops.logoUrl,
        },
        product: {
          id: products.id,
          shopId: products.shopId,
          name: products.name,
          summary: products.summary,
          type: products.type,
          basePrice: products.basePrice,
          currency: products.currency,
          billingMode: products.billingMode,
          tags: products.tags,
          entitlementConfig: products.entitlementConfig,
        },
        offer: {
          id: commerceOffers.id,
          shopId: commerceOffers.shopId,
          productId: commerceOffers.productId,
          priceOverride: commerceOffers.priceOverride,
          currency: commerceOffers.currency,
          status: commerceOffers.status,
        },
        paidFile,
        buyer: {
          id: users.id,
          username: users.username,
          displayName: users.displayName,
          avatarUrl: users.avatarUrl,
        },
        order: {
          id: orders.id,
          orderNo: orders.orderNo,
          shopId: orders.shopId,
          buyerId: orders.buyerId,
          status: orders.status,
          totalAmount: orders.totalAmount,
          buyerNote: orders.buyerNote,
          sellerNote: orders.sellerNote,
          paidAt: orders.paidAt,
          shippedAt: orders.shippedAt,
          completedAt: orders.completedAt,
          cancelledAt: orders.cancelledAt,
          createdAt: orders.createdAt,
          updatedAt: orders.updatedAt,
        },
      })
      .from(entitlements)
      .leftJoin(shops, eq(entitlements.shopId, shops.id))
      .leftJoin(products, eq(entitlements.productId, products.id))
      .leftJoin(commerceOffers, eq(entitlements.offerId, commerceOffers.id))
      .leftJoin(users, eq(entitlements.userId, users.id))
      .leftJoin(
        orders,
        matchedOrderId
          ? and(
              eq(orders.id, matchedOrderId),
              eq(orders.buyerId, entitlements.userId),
              belongsToOrder(matchedOrderId),
            )
          : eq(entitlements.orderId, orders.id),
      )
      .leftJoin(shopFiles, deliveryFile)
      .leftJoin(
        workspaceNodes,
        and(
          eq(entitlements.resourceType, 'workspace_file'),
          authorizedGrant(),
          sql`${entitlements.resourceId} = ${workspaceNodes.id}::text`,
        ),
      )
      .where(eq(entitlements.id, id))
      .limit(1)

    const row = rows[0]
    if (!row) return null

    const fulfillmentJobs = await this.db
      .select()
      .from(commerceFulfillmentJobs)
      .where(eq(commerceFulfillmentJobs.entitlementId, id))
      .orderBy(desc(commerceFulfillmentJobs.createdAt))

    return {
      ...row.entitlement,
      usable: row.usable,
      shop: row.shop?.id ? row.shop : null,
      product: row.product?.id ? row.product : null,
      offer: row.offer?.id ? row.offer : null,
      paidFile: row.paidFile?.id ? row.paidFile : null,
      buyer: row.buyer?.id ? row.buyer : null,
      order: row.order?.id ? row.order : null,
      fulfillmentJobs,
    }
  }

  async findFirstByOrderIdWithDetails(orderId: string) {
    const rows = await this.db
      .select({ id: entitlements.id })
      .from(entitlements)
      .where(belongsToOrder(orderId))
      .orderBy(desc(entitlements.createdAt))
      .limit(1)
    const entitlementId = rows[0]?.id
    return entitlementId ? this.findByIdWithDetails(entitlementId, orderId) : null
  }

  async findByShop(shopId: string, opts?: { limit?: number; offset?: number }) {
    const rows = await this.db
      .select({
        entitlement: entitlements,
        usable: sql<boolean>`(${activeGrant()}) and (${authorizedGrant()})`,
        buyer: {
          id: users.id,
          username: users.username,
          displayName: users.displayName,
          avatarUrl: users.avatarUrl,
        },
        product: {
          id: products.id,
          shopId: products.shopId,
          name: products.name,
          summary: products.summary,
          type: products.type,
          basePrice: products.basePrice,
          currency: products.currency,
          billingMode: products.billingMode,
          tags: products.tags,
          entitlementConfig: products.entitlementConfig,
        },
        offer: {
          id: commerceOffers.id,
          shopId: commerceOffers.shopId,
          productId: commerceOffers.productId,
          priceOverride: commerceOffers.priceOverride,
          currency: commerceOffers.currency,
          status: commerceOffers.status,
        },
        paidFile,
        order: {
          id: orders.id,
          orderNo: orders.orderNo,
          shopId: orders.shopId,
          buyerId: orders.buyerId,
          status: orders.status,
          totalAmount: orders.totalAmount,
          buyerNote: orders.buyerNote,
          sellerNote: orders.sellerNote,
          paidAt: orders.paidAt,
          shippedAt: orders.shippedAt,
          completedAt: orders.completedAt,
          cancelledAt: orders.cancelledAt,
          createdAt: orders.createdAt,
          updatedAt: orders.updatedAt,
        },
      })
      .from(entitlements)
      .leftJoin(users, eq(entitlements.userId, users.id))
      .leftJoin(products, eq(entitlements.productId, products.id))
      .leftJoin(commerceOffers, eq(entitlements.offerId, commerceOffers.id))
      .leftJoin(orders, eq(entitlements.orderId, orders.id))
      .leftJoin(shopFiles, deliveryFile)
      .leftJoin(
        workspaceNodes,
        and(
          eq(entitlements.resourceType, 'workspace_file'),
          authorizedGrant(),
          sql`${entitlements.resourceId} = ${workspaceNodes.id}::text`,
        ),
      )
      .where(eq(entitlements.shopId, shopId))
      .orderBy(desc(entitlements.createdAt))
      .limit(opts?.limit ?? 100)
      .offset(opts?.offset ?? 0)

    return rows.map((row) => ({
      ...row.entitlement,
      usable: row.usable,
      buyer: row.buyer?.id ? row.buyer : null,
      product: row.product?.id ? row.product : null,
      offer: row.offer?.id ? row.offer : null,
      paidFile: row.paidFile?.id ? row.paidFile : null,
      order: row.order?.id ? row.order : null,
    }))
  }

  async findResourceEntitlements(
    input: {
      userId: string
      resourceType: string
      resourceId: string
      capabilities?: string[]
      serverId?: string | null
      limit?: number
      shopId?: string
      lock?: boolean
      redeemableBy?: string
      entitlementId?: string
    },
    db: DbLike = this.db,
  ) {
    const conditions = [
      eq(entitlements.userId, input.userId),
      eq(entitlements.resourceType, input.resourceType),
      eq(entitlements.resourceId, input.resourceId),
    ]
    conditions.push(authorizedGrant())
    if (input.redeemableBy) {
      conditions.push(activeGrant(), availableForRedemption(input.redeemableBy))
    }
    if (input.shopId) conditions.push(eq(entitlements.shopId, input.shopId))
    if (input.entitlementId) conditions.push(eq(entitlements.id, input.entitlementId))
    if (input.capabilities?.length) {
      conditions.push(inArray(entitlements.capability, input.capabilities))
    }
    if (input.serverId) conditions.push(eq(entitlements.serverId, input.serverId))
    else if (input.serverId === null) conditions.push(isNull(entitlements.serverId))

    const query = db
      .select()
      .from(entitlements)
      .where(and(...conditions))
      .orderBy(desc(activeGrant()), desc(entitlements.createdAt), desc(entitlements.id))
      .limit(input.limit ?? 10)
    return input.lock ? query.for('update') : query
  }

  async create(data: {
    userId: string
    serverId?: string | null
    shopId?: string | null
    orderId?: string
    productId?: string
    offerId?: string | null
    scopeKind?: 'server' | 'user'
    resourceType: string
    resourceId: string
    capability?: string
    status?:
      | 'active'
      | 'expired'
      | 'cancelled'
      | 'revoked'
      | 'renewal_failed'
      | 'pending_force_majeure_review'
    startsAt?: Date
    expiresAt?: Date
    nextRenewalAt?: Date | null
    metadata?: Record<string, unknown>
  }) {
    const r = await this.db.insert(entitlements).values(data).returning()
    return r[0] ?? null
  }

  async update(
    id: string,
    data: Partial<{
      renewalOrderId: string | null
      status:
        | 'active'
        | 'expired'
        | 'cancelled'
        | 'revoked'
        | 'renewal_failed'
        | 'pending_force_majeure_review'
      isActive: boolean
      expiresAt: Date | null
      nextRenewalAt: Date | null
      cancelledAt: Date | null
      revokedAt: Date | null
      cancelReason: string | null
      revocationReason: string | null
      metadata: Record<string, unknown>
    }>,
    db: DbLike = this.db,
  ) {
    const r = await db
      .update(entitlements)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(entitlements.id, id))
      .returning()
    return r[0] ?? null
  }

  async revoke(id: string, reason?: string) {
    return this.update(id, {
      isActive: false,
      status: 'revoked',
      revokedAt: new Date(),
      revocationReason: reason ?? null,
    })
  }

  async listPeriods(id: string, limit: number, offset: number) {
    const periods = entitlementPeriods
    return this.db
      .select({
        orderId: periods.orderId,
        entitlementId: periods.entitlementId,
        kind: periods.kind,
        orderNo: orders.orderNo,
        status: orders.status,
        paidAt: periods.paidAt,
        paidAmount: periods.paidAmount,
        startsAt: periods.startsAt,
        expiresAt: periods.expiresAt,
        refundedAmount: sql<number>`coalesce((SELECT sum(t.amount) FROM ${walletTransactions} t
        JOIN ${wallets} w ON w.id=t.wallet_id WHERE w.user_id=${orders.buyerId} AND t.reference_type='order'
        AND t.reference_id=${orders.id} AND t.type='refund'),0)::integer`,
      })
      .from(periods)
      .innerJoin(orders, eq(orders.id, periods.orderId))
      .innerJoin(
        entitlements,
        and(eq(entitlements.id, periods.entitlementId), eq(entitlements.userId, orders.buyerId)),
      )
      .where(eq(periods.entitlementId, id))
      .orderBy(desc(periods.paidAt), desc(periods.orderId))
      .limit(limit)
      .offset(offset)
  }

  async findDueRenewals(now = new Date(), limit = 100) {
    return this.db
      .select()
      .from(entitlements)
      .where(
        and(
          eq(entitlements.status, 'active'),
          eq(entitlements.isActive, true),
          isNull(entitlements.revokedAt),
          isNull(entitlements.cancelledAt),
          lte(entitlements.startsAt, now),
          lte(entitlements.nextRenewalAt, now),
          sql`(${entitlements.expiresAt} is null or ${entitlements.expiresAt}<=${now.toISOString()}::timestamptz)`,
        ),
      )
      .orderBy(entitlements.nextRenewalAt, entitlements.id)
      .limit(limit)
  }
}
