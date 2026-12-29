import { and, eq, gte, isNotNull, lt, sql } from 'drizzle-orm'
import type { AppContainer } from '../../bootstrap/services'
import { channels, inviteCodes, messages, servers as serversTable, users } from '../../db/schema'
import type { Hono } from 'hono'

export function registerAdminStatistics(adminHandler: Hono, container: AppContainer) {
  // ── Stats ─────────────────────────────────────────
  adminHandler.get('/stats', async (c) => {
    const inviteCodeDao = container.resolve('inviteCodeDao')
    const db = container.resolve('db')

    const now = new Date()
    const daysQuery = Number.parseInt(c.req.query('days') ?? '14', 10)
    const trendWindowDays = Number.isFinite(daysQuery) ? Math.max(7, Math.min(60, daysQuery)) : 14
    const endExclusive = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
    )
    const startInclusive = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - trendWindowDays + 1),
    )
    const toDate = (value: Date) => value.toISOString().slice(0, 10)

    const [
      userCountResult,
      onlineUserCountResult,
      serverCountResult,
      totalCodes,
      usedCodes,
      msgCountResult,
      chCountResult,
    ] = await Promise.all([
      db.select({ count: sql<number>`count(*)::int` }).from(users),
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(users)
        .where(eq(users.status, 'online')),
      db.select({ count: sql<number>`count(*)::int` }).from(serversTable),
      inviteCodeDao.count(),
      inviteCodeDao.countUsed(),
      db.select({ count: sql<number>`count(*)` }).from(messages),
      db.select({ count: sql<number>`count(*)` }).from(channels),
    ])

    const [userGrowthRows, messageActivityRows, inviteUsedRows] = await Promise.all([
      db
        .select({
          date: sql<string>`${users.createdAt}::date`.as('date'),
          newUsers: sql<number>`count(*)::int`,
        })
        .from(users)
        .where(and(gte(users.createdAt, startInclusive), lt(users.createdAt, endExclusive)))
        .groupBy(sql`${users.createdAt}::date`)
        .orderBy(sql`${users.createdAt}::date`),
      db
        .select({
          date: sql<string>`${messages.createdAt}::date`.as('date'),
          messageCount: sql<number>`count(*)::int`,
          activeUsers: sql<number>`count(distinct ${messages.authorId})::int`,
        })
        .from(messages)
        .where(and(gte(messages.createdAt, startInclusive), lt(messages.createdAt, endExclusive)))
        .groupBy(sql`${messages.createdAt}::date`)
        .orderBy(sql`${messages.createdAt}::date`),
      db
        .select({
          date: sql<string>`${inviteCodes.usedAt}::date`.as('date'),
          usedInviteCodes: sql<number>`count(*)::int`,
        })
        .from(inviteCodes)
        .where(
          and(
            isNotNull(inviteCodes.usedAt),
            gte(inviteCodes.usedAt, startInclusive),
            lt(inviteCodes.usedAt, endExclusive),
          ),
        )
        .groupBy(sql`${inviteCodes.usedAt}::date`)
        .orderBy(sql`${inviteCodes.usedAt}::date`),
    ])

    const totalUsers = Number(userCountResult[0]?.count ?? 0)
    const onlineUsers = Number(onlineUserCountResult[0]?.count ?? 0)
    const totalServers = Number(serverCountResult[0]?.count ?? 0)
    const trendMap = new Map<
      string,
      {
        date: string
        newUsers: number
        messages: number
        activeUsers: number
        usedInviteCodes: number
      }
    >()

    for (let i = 0; i < trendWindowDays; i++) {
      const pointDate = new Date(startInclusive)
      pointDate.setUTCDate(pointDate.getUTCDate() + i)
      trendMap.set(toDate(pointDate), {
        date: toDate(pointDate),
        newUsers: 0,
        messages: 0,
        activeUsers: 0,
        usedInviteCodes: 0,
      })
    }

    for (const row of userGrowthRows) {
      const key = row.date
      const item = trendMap.get(key)
      if (item) item.newUsers = Number(row.newUsers ?? 0)
    }

    for (const row of messageActivityRows) {
      const key = row.date
      const item = trendMap.get(key)
      if (item) {
        item.messages = Number(row.messageCount ?? 0)
        item.activeUsers = Number(row.activeUsers ?? 0)
      }
    }

    for (const row of inviteUsedRows) {
      const key = row.date
      const item = trendMap.get(key)
      if (item) item.usedInviteCodes = Number(row.usedInviteCodes ?? 0)
    }

    const trend = [...trendMap.values()].sort((a, b) => a.date.localeCompare(b.date))

    return c.json({
      totalUsers,
      onlineUsers,
      totalServers,
      totalMessages: Number(msgCountResult[0]?.count ?? 0),
      totalChannels: Number(chCountResult[0]?.count ?? 0),
      totalInviteCodes: totalCodes,
      usedInviteCodes: usedCodes,
      trends: {
        periodDays: trendWindowDays,
        points: trend,
      },
    })
  })
}
