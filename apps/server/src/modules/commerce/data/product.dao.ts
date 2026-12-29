import { and, count, desc, eq, ilike, inArray, notInArray, or, sql } from 'drizzle-orm'
import type { Database, DatabaseTransaction } from '../../../db'
import { productMedia, products, skus } from '../../../db/schema'

type EntitlementConfig = {
  resourceType?: string
  resourceId?: string
  capability?: string
  durationSeconds?: number | null
  renewalPeriodSeconds?: number | null
  privilegeDescription?: string
}

type EntitlementConfigInput = EntitlementConfig | EntitlementConfig[]

export class ProductDao {
  constructor(private deps: { db: Database | DatabaseTransaction }) {}
  private get db() {
    return this.deps.db
  }

  async findById(id: string) {
    const r = await this.db.select().from(products).where(eq(products.id, id)).limit(1)
    return r[0] ?? null
  }

  async findByShopId(
    shopId: string,
    opts?: {
      status?: 'draft' | 'active' | 'archived'
      categoryId?: string
      keyword?: string
      tag?: string
      limit?: number
      offset?: number
    },
  ) {
    const conditions = [eq(products.shopId, shopId)]
    if (opts?.status) conditions.push(eq(products.status, opts.status))
    if (opts?.categoryId) conditions.push(eq(products.categoryId, opts.categoryId))
    if (opts?.keyword) {
      const query = `%${opts.keyword}%`
      const match = or(
        ilike(products.name, query),
        ilike(products.summary, query),
        ilike(products.description, query),
        sql`${products.tags}::text ilike ${query}`,
      )
      if (match) conditions.push(match)
    }
    // The first tag is the product family. Compute choices from the same
    // visible shop and status, before applying this choice or paginating.
    const primary = sql<string>`${products.tags}->>0`
    const choices = this.db
      .selectDistinct({ name: primary })
      .from(products)
      .where(and(...conditions, sql`length(${primary}) between 1 and 80`))
      .orderBy(primary)
      .limit(100)
    if (opts?.tag) conditions.push(sql`${primary}=${opts.tag}`)

    const limit = opts?.limit ?? 50
    const offset = opts?.offset ?? 0
    const where = and(...conditions)
    const totals = this.db
      .select({ total: count().as('total') })
      .from(products)
      .where(where)
      .as('totals')
    const page = this.db
      .select()
      .from(products)
      .where(where)
      .orderBy(desc(products.createdAt), desc(products.id))
      .limit(limit)
      .offset(offset)
      .as('page')
    const [keys, rows] = await Promise.all([
      choices,
      this.db
        .select()
        .from(totals)
        .leftJoin(page, sql`true`)
        .orderBy(desc(page.createdAt), desc(page.id)),
    ])
    const total = rows[0]?.totals.total ?? 0
    const items = rows.flatMap((row) => (row.page?.id ? [row.page] : []))
    const next = offset + items.length
    return {
      items,
      total,
      tags: keys.map((row) => row.name),
      nextOffset: next < total ? next : null,
    }
  }

  async create(data: {
    shopId: string
    name: string
    slug: string
    type?: 'physical' | 'entitlement'
    billingMode?: 'one_time' | 'fixed_duration' | 'subscription'
    status?: 'draft' | 'active' | 'archived'
    description?: string
    summary?: string
    basePrice?: number
    specNames?: string[]
    tags?: string[]
    entitlementConfig?: EntitlementConfigInput
    categoryId?: string
  }) {
    const r = await this.db.insert(products).values(data).returning()
    return r[0] ?? null
  }

  async updateByShopIdAndId(
    shopId: string,
    id: string,
    data: Partial<{
      name: string
      slug: string
      type: 'physical' | 'entitlement'
      billingMode: 'one_time' | 'fixed_duration' | 'subscription'
      status: 'draft' | 'active' | 'archived'
      description: string | null
      summary: string | null
      basePrice: number
      specNames: string[]
      tags: string[]
      entitlementConfig: EntitlementConfigInput | null
      categoryId: string | null
    }>,
  ) {
    const r = await this.db
      .update(products)
      .set({ ...data, updatedAt: new Date() })
      .where(and(eq(products.shopId, shopId), eq(products.id, id)))
      .returning()
    return r[0] ?? null
  }
}

/* ═══════════════════ Product Media ═══════════════════ */

export class ProductMediaDao {
  constructor(private deps: { db: Database | DatabaseTransaction }) {}
  private get db() {
    return this.deps.db
  }

  async groupByProduct(ids: string[]) {
    const grouped = new Map<string, (typeof productMedia.$inferSelect)[]>()
    if (!ids.length) return grouped
    const rows = await this.db
      .select()
      .from(productMedia)
      .where(inArray(productMedia.productId, ids))
      .orderBy(productMedia.productId, productMedia.position, productMedia.id)
    for (const row of rows) {
      const group = grouped.get(row.productId)
      if (group) group.push(row)
      else grouped.set(row.productId, [row])
    }
    return grouped
  }

  async findByProductId(productId: string) {
    return this.db
      .select()
      .from(productMedia)
      .where(eq(productMedia.productId, productId))
      .orderBy(productMedia.position)
  }

  async create(data: {
    productId: string
    type?: string
    url: string
    thumbnailUrl?: string | null
    position?: number
  }) {
    const r = await this.db.insert(productMedia).values(data).returning()
    return r[0] ?? null
  }

  async deleteByProductId(productId: string) {
    await this.db.delete(productMedia).where(eq(productMedia.productId, productId))
  }
}

/* ═══════════════════ SKU ═══════════════════ */

export class SkuDao {
  constructor(private deps: { db: Database | DatabaseTransaction }) {}
  private get db() {
    return this.deps.db
  }

  async groupByProduct(ids: string[]) {
    const grouped = new Map<string, (typeof skus.$inferSelect)[]>()
    if (!ids.length) return grouped
    const rows = await this.db
      .select()
      .from(skus)
      .where(inArray(skus.productId, ids))
      .orderBy(skus.productId, skus.id)
    for (const row of rows) {
      const group = grouped.get(row.productId)
      if (group) group.push(row)
      else grouped.set(row.productId, [row])
    }
    return grouped
  }

  async findByProductId(productId: string) {
    return this.db.select().from(skus).where(eq(skus.productId, productId))
  }

  async findById(id: string) {
    const r = await this.db.select().from(skus).where(eq(skus.id, id)).limit(1)
    return r[0] ?? null
  }

  async create(data: {
    productId: string
    specValues?: string[]
    price: number
    stock?: number
    imageUrl?: string | null
    skuCode?: string | null
    isActive?: boolean
  }) {
    const r = await this.db.insert(skus).values(data).returning()
    return r[0] ?? null
  }

  async update(
    id: string,
    data: Partial<{
      specValues: string[]
      price: number
      stock: number
      imageUrl: string | null
      skuCode: string | null
      isActive: boolean
    }>,
  ) {
    const r = await this.db
      .update(skus)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(skus.id, id))
      .returning()
    return r[0] ?? null
  }

  async deactivateMissing(productId: string, activeIds: string[]) {
    const filters = [eq(skus.productId, productId)]
    if (activeIds.length > 0) filters.push(notInArray(skus.id, activeIds))
    await this.db
      .update(skus)
      .set({ isActive: false, updatedAt: new Date() })
      .where(and(...filters))
  }
}
