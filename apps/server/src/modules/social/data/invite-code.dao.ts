import { apiError } from '../../../lib/api-error'
import { and, eq, isNull, sql } from 'drizzle-orm'
import type { Database, DatabaseExecutor } from '../../../db'
import { inviteCodes, users } from '../../../db/schema'

export class InviteCodeDao {
  constructor(private deps: { db: Database }) {}

  private get db() {
    return this.deps.db
  }

  async create(data: { code: string; createdBy: string; note?: string }) {
    const [created] = await this.createMany([data])
    return created
  }

  async createMany(rows: { code: string; createdBy: string; note?: string }[]) {
    return this.db.insert(inviteCodes).values(rows).returning()
  }

  async findByCode(code: string) {
    const result = await this.db
      .select()
      .from(inviteCodes)
      .where(eq(inviteCodes.code, code))
      .limit(1)
    return result[0] ?? null
  }

  async findByUsedBy(userId: string, db: DatabaseExecutor = this.db) {
    const result = await db
      .select()
      .from(inviteCodes)
      .where(eq(inviteCodes.usedBy, userId))
      .limit(1)
    return result[0] ?? null
  }

  async findAvailable(code: string) {
    const result = await this.db
      .select()
      .from(inviteCodes)
      .where(
        and(
          eq(inviteCodes.code, code),
          eq(inviteCodes.isActive, true),
          isNull(inviteCodes.usedBy),
          isNull(inviteCodes.usedAt),
        ),
      )
      .limit(1)
    return result[0] ?? null
  }

  async markUsed(id: string, userId: string, db: DatabaseExecutor = this.db) {
    const result = await db
      .update(inviteCodes)
      .set({ usedBy: userId, usedAt: new Date(), isActive: false })
      .where(
        and(
          eq(inviteCodes.id, id),
          eq(inviteCodes.isActive, true),
          isNull(inviteCodes.usedBy),
          isNull(inviteCodes.usedAt),
        ),
      )
      .returning()
    return result[0] ?? null
  }

  private unredeemed(id: string, creator?: string) {
    return and(
      eq(inviteCodes.id, id),
      creator === undefined ? undefined : eq(inviteCodes.createdBy, creator),
      isNull(inviteCodes.usedBy),
      isNull(inviteCodes.usedAt),
    )
  }

  private async mutationFailed(id: string, creator?: string): Promise<never> {
    const [row] = await this.db
      .select({ id: inviteCodes.id })
      .from(inviteCodes)
      .where(
        and(
          eq(inviteCodes.id, id),
          creator === undefined ? undefined : eq(inviteCodes.createdBy, creator),
        ),
      )
      .limit(1)
    if (!row) throw apiError('INVITE_NOT_FOUND', 404)
    throw apiError('INVITE_ALREADY_REDEEMED', 409)
  }

  async deactivate(id: string, creator?: string) {
    const [result] = await this.db
      .update(inviteCodes)
      .set({ isActive: false })
      .where(this.unredeemed(id, creator))
      .returning()
    return result ?? this.mutationFailed(id, creator)
  }

  async findAll(limit = 50, offset = 0) {
    const rows = await this.db
      .select({
        inviteCode: inviteCodes,
        createdByUser: {
          id: users.id,
          username: users.username,
          displayName: users.displayName,
        },
      })
      .from(inviteCodes)
      .leftJoin(users, eq(inviteCodes.createdBy, users.id))
      .orderBy(sql`${inviteCodes.createdAt} DESC`, inviteCodes.id)
      .limit(limit)
      .offset(offset)

    return rows.map((r) => ({
      ...r.inviteCode,
      createdByUser: r.createdByUser,
    }))
  }

  async count() {
    const result = await this.db.select({ count: sql<number>`count(*)` }).from(inviteCodes)
    return Number(result[0]?.count ?? 0)
  }

  async countUsed() {
    const result = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(inviteCodes)
      .where(sql`${inviteCodes.usedBy} IS NOT NULL`)
    return Number(result[0]?.count ?? 0)
  }

  async delete(id: string, creator?: string) {
    // Membership reads this grant for its full lifetime. A redeemed code cannot be withdrawn.
    const [row] = await this.db
      .delete(inviteCodes)
      .where(this.unredeemed(id, creator))
      .returning({ id: inviteCodes.id })
    if (!row) await this.mutationFailed(id, creator)
  }

  /** Find all invite codes created by a specific user, with used-by user info */
  async findByCreator(userId: string, limit = 50, offset = 0) {
    const usedByUser = {
      id: users.id,
      username: users.username,
      displayName: users.displayName,
      avatarUrl: users.avatarUrl,
    }

    // Self-join: get usedBy user info
    const rows = await this.db
      .select({
        inviteCode: inviteCodes,
        usedByUser: usedByUser,
      })
      .from(inviteCodes)
      .leftJoin(users, eq(inviteCodes.usedBy, users.id))
      .where(eq(inviteCodes.createdBy, userId))
      .orderBy(sql`${inviteCodes.createdAt} DESC`, inviteCodes.id)
      .limit(limit)
      .offset(offset)

    return rows.map((r) => ({
      ...r.inviteCode,
      usedByUser: r.usedByUser?.id ? r.usedByUser : null,
    }))
  }
}
