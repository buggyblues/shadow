import { selectSku } from '../sku-selection'
import { and, eq, isNull, sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import { apiError } from '../../../lib/api-error'
import { cartItems, products, skus, productMedia } from '../../../db/schema'

export class CartDao {
  constructor(private deps: { db: Database }) {}
  private get db() {
    return this.deps.db
  }

  async forShop(userId: string, shopId: string) {
    return this.db
      .select({
        line: cartItems,
        product: {
          id: products.id,
          name: products.name,
          status: products.status,
          basePrice: products.basePrice,
          type: products.type,
        },
        sku: {
          id: skus.id,
          specValues: skus.specValues,
          price: skus.price,
          stock: skus.stock,
          imageUrl: skus.imageUrl,
        },
        cover: sql<
          string | null
        >`(select m.url from ${productMedia} m where m.product_id=${products.id} order by m.position,m.id limit 1)`,
      })
      .from(cartItems)
      .innerJoin(
        products,
        and(eq(products.id, cartItems.productId), eq(products.shopId, cartItems.shopId)),
      )
      .leftJoin(skus, and(eq(skus.id, cartItems.skuId), eq(skus.productId, products.id)))
      .where(and(eq(cartItems.userId, userId), eq(cartItems.shopId, shopId)))
      .orderBy(cartItems.createdAt, cartItems.id)
  }

  async upsert(data: {
    userId: string
    shopId: string
    productId: string
    skuId?: string
    quantity: number
  }) {
    return this.db.transaction(async (tx) => {
      // Checkout and SKU replacement use the same product lock. Serialize
      // concurrent cart inserts, including the no-SKU case where NULL != NULL.
      const [product] = await tx
        .select({ id: products.id, basePrice: products.basePrice })
        .from(products)
        .where(
          and(
            eq(products.id, data.productId),
            eq(products.shopId, data.shopId),
            eq(products.status, 'active'),
          ),
        )
        .for('update')
      if (!product) throw apiError('PRODUCT_UNAVAILABLE', 409)
      const variants = await tx
        .select()
        .from(skus)
        .where(
          and(eq(skus.productId, product.id), data.skuId ? eq(skus.id, data.skuId) : undefined),
        )
      const skuId = selectSku(variants, product.basePrice, data.skuId)?.id
      const match = and(
        eq(cartItems.userId, data.userId),
        eq(cartItems.shopId, data.shopId),
        eq(cartItems.productId, product.id),
        skuId ? eq(cartItems.skuId, skuId) : isNull(cartItems.skuId),
      )
      const [saved] = await tx
        .update(cartItems)
        .set({ quantity: data.quantity, updatedAt: new Date() })
        .where(match)
        .returning()
      if (saved) return saved
      const [created] = await tx
        .insert(cartItems)
        .values({ ...data, skuId })
        .returning()
      if (!created) throw apiError('CART_WRITE_FAILED', 500)
      return created
    })
  }

  async updateQuantity(id: string, userId: string, shopId: string, quantity: number) {
    const match = and(
      eq(cartItems.id, id),
      eq(cartItems.userId, userId),
      eq(cartItems.shopId, shopId),
    )
    const [row] =
      quantity <= 0
        ? await this.db.delete(cartItems).where(match).returning()
        : await this.db
            .update(cartItems)
            .set({ quantity, updatedAt: new Date() })
            .where(match)
            .returning()
    if (!row) throw apiError('CART_ITEM_NOT_FOUND', 404)
    return quantity > 0 ? row : null
  }

  async clearByShop(userId: string, shopId: string) {
    await this.db
      .delete(cartItems)
      .where(and(eq(cartItems.userId, userId), eq(cartItems.shopId, shopId)))
  }
}
