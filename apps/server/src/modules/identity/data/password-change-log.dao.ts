import { desc, eq, sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import { passwordChangeLogs, users } from '../../../db/schema'

export class PasswordChangeLogDao {
  constructor(private deps: { db: Database }) {}

  private get db() {
    return this.deps.db
  }

  async create(data: {
    userId: string
    ipAddress?: string
    userAgent?: string
    success: boolean
    failureReason?: string
  }) {
    const result = await this.db
      .insert(passwordChangeLogs)
      .values({
        userId: data.userId,
        ipAddress: data.ipAddress,
        userAgent: data.userAgent,
        success: data.success,
        failureReason: data.failureReason,
      })
      .returning()
    return result[0]
  }

  async listForAdmin(limit: number, offset: number, userId?: string) {
    const filter = userId ? eq(passwordChangeLogs.userId, userId) : undefined
    const [rows, [count]] = await Promise.all([
      this.db
        .select({
          log: passwordChangeLogs,
          user: {
            id: users.id,
            email: users.email,
            username: users.username,
            displayName: users.displayName,
          },
        })
        .from(passwordChangeLogs)
        .innerJoin(users, eq(passwordChangeLogs.userId, users.id))
        .where(filter)
        .orderBy(desc(passwordChangeLogs.createdAt), desc(passwordChangeLogs.id))
        .limit(limit)
        .offset(offset),
      this.db.select({ total: sql<number>`count(*)::int` }).from(passwordChangeLogs).where(filter),
    ])
    return { items: rows.map(({ log, user }) => ({ ...log, user })), total: count?.total ?? 0 }
  }
}
