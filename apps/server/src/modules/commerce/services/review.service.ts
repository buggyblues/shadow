import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import { orders, orderItems, products, reviews, users } from '../../../db/schema'
import { apiError } from '../../../lib/api-error'
import type { Actor } from '../../../security/actor'
import { lockMerchant } from '../merchant-policy'
import type { CreateReview } from '../validation/shop.schema'

// These fields are safe for readers and the seller, including for anonymous reviews.
const publicFields = {
  id: reviews.id,
  productId: reviews.productId,
  rating: reviews.rating,
  content: reviews.content,
  images: reviews.images,
  isAnonymous: reviews.isAnonymous,
  reply: reviews.reply,
  repliedAt: reviews.repliedAt,
  createdAt: reviews.createdAt,
  updatedAt: reviews.updatedAt,
}

export class ReviewService {
  constructor(private deps: { db: Database }) {}

  async getProductReviews(productId: string, limit: number, offset: number) {
    const rows = await this.deps.db
      .select({
        ...publicFields,
        authorName: sql<string>`case when ${reviews.isAnonymous} then '匿名用户'
        else coalesce(${users.displayName},${users.username},'用户') end`,
      })
      .from(reviews)
      .leftJoin(users, eq(reviews.userId, users.id))
      .where(eq(reviews.productId, productId))
      .orderBy(desc(reviews.createdAt), desc(reviews.id))
      .limit(limit + 1)
      .offset(offset)
    return { items: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null }
  }

  async getOrderReviews(orderId: string, userId: string) {
    const [order] = await this.deps.db
      .select({ id: orders.id })
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.buyerId, userId)))
    if (!order) throw apiError('ORDER_NOT_FOUND', 404)
    return this.deps.db
      .select(publicFields)
      .from(reviews)
      .where(and(eq(reviews.orderId, orderId), eq(reviews.userId, userId)))
      .orderBy(desc(reviews.createdAt), desc(reviews.id))
  }

  async createReview(userId: string, orderId: string, input: CreateReview) {
    const { productId, rating, images, content, isAnonymous } = input
    return this.deps.db.transaction(async (tx) => {
      const [order] = await tx
        .select({ buyerId: orders.buyerId, status: orders.status, shopId: orders.shopId })
        .from(orders)
        .where(eq(orders.id, orderId))
        .for('share')
      if (!order) throw apiError('ORDER_NOT_FOUND', 404)
      if (order.buyerId !== userId) throw apiError('ORDER_FORBIDDEN', 403)
      if (!['delivered', 'completed'].includes(order.status))
        throw apiError('ORDER_NOT_DELIVERED', 400)

      // Serialize reviews of this product so the duplicate check and the rating
      // aggregate also hold when separate orders complete at the same time.
      const [item] = await tx
        .select({ id: products.id })
        .from(orderItems)
        .innerJoin(products, eq(products.id, orderItems.productId))
        .where(
          and(
            eq(orderItems.orderId, orderId),
            eq(products.id, productId),
            eq(products.shopId, order.shopId),
          ),
        )
        .limit(1)
        .for('update', { of: products })
      if (!item) throw apiError('PRODUCT_NOT_PURCHASED', 400)
      const [prior] = await tx
        .select({ id: reviews.id })
        .from(reviews)
        .where(and(eq(reviews.orderId, orderId), eq(reviews.productId, productId)))
        .limit(1)
      if (prior) throw apiError('ALREADY_REVIEWED', 400)
      const [review] = await tx
        .insert(reviews)
        .values({
          productId,
          orderId,
          userId,
          rating,
          content,
          images,
          isAnonymous,
        })
        .returning(publicFields)
      if (!review) throw apiError('REVIEW_NOT_CREATED', 500)
      const [stats] = await tx
        .select({
          avgRating: sql<number>`avg(${reviews.rating})::int`,
          ratingCount: sql<number>`count(*)::int`,
        })
        .from(reviews)
        .where(eq(reviews.productId, productId))
      if (!stats) throw apiError('RATING_UNAVAILABLE', 500)
      await tx
        .update(products)
        .set({ ...stats, updatedAt: new Date() })
        .where(eq(products.id, productId))
      return review
    })
  }

  async replyToReview(actor: Actor, shopId: string, reviewId: string, reply: string) {
    return this.deps.db.transaction(async (tx) => {
      await lockMerchant(tx, actor, shopId)
      const owned = tx.select({ id: products.id }).from(products).where(eq(products.shopId, shopId))
      const now = new Date()
      const [review] = await tx
        .update(reviews)
        .set({ reply, repliedAt: now, updatedAt: now })
        .where(and(eq(reviews.id, reviewId), inArray(reviews.productId, owned)))
        .returning(publicFields)
      if (!review) throw apiError('REVIEW_NOT_FOUND', 404)
      return review
    })
  }
}
