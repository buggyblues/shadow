import { and, desc, eq, inArray } from 'drizzle-orm'
import type { Database } from '../../../db'
import { orderItems, orders } from '../../../db/schema'

export type OrderScope =
  | { kind: 'buyer'; userId: string; shopId?: string }
  | { kind: 'merchant'; userId: string; shopId: string }

export type OrderPageQuery = {
  status?: typeof orders.$inferSelect.status
  limit: number
  offset: number
}

export class OrderDao {
  constructor(private deps: { db: Database }) {}
  private get db() {
    return this.deps.db
  }

  async findById(id: string) {
    const r = await this.db.select().from(orders).where(eq(orders.id, id)).limit(1)
    return r[0] ?? null
  }

  async list(scope: OrderScope, { status, limit, offset }: OrderPageQuery) {
    // A shop filter can only narrow a buyer's history. The merchant route
    // authenticates its manager before it enters the same ordered query.
    const ownership =
      scope.kind === 'merchant'
        ? eq(orders.shopId, scope.shopId)
        : and(
            eq(orders.buyerId, scope.userId),
            scope.shopId ? eq(orders.shopId, scope.shopId) : undefined,
          )
    return this.db
      .select()
      .from(orders)
      .where(and(ownership, status ? eq(orders.status, status) : undefined))
      .orderBy(desc(orders.createdAt), desc(orders.id))
      .limit(limit)
      .offset(offset)
  }

  async withItems(list: (typeof orders.$inferSelect)[]) {
    if (!list.length) return []
    const lines = await this.db
      .select()
      .from(orderItems)
      .where(
        inArray(
          orderItems.orderId,
          list.map((o) => o.id),
        ),
      )
      .orderBy(orderItems.orderId, orderItems.createdAt, orderItems.id)
    const grouped = new Map<string, typeof lines>()
    for (const item of lines) {
      const group = grouped.get(item.orderId)
      if (group) group.push(item)
      else grouped.set(item.orderId, [item])
    }
    return list.map((order) => ({ ...order, items: grouped.get(order.id) ?? [] }))
  }

  async getItems(orderId: string) {
    return this.db
      .select()
      .from(orderItems)
      .where(eq(orderItems.orderId, orderId))
      .orderBy(orderItems.createdAt, orderItems.id)
  }
}
