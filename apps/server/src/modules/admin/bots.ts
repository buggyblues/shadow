import { and, asc, desc, eq, ilike, or, type SQL, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import type { AppContainer } from '../../bootstrap/services'
import { agents as bots, users } from '../../db/schema'
import {
  ADMIN_USER_SORT_ORDERS,
  adminPage,
  adminPagination,
  isOneOf,
  resolveIdentityImage,
} from './shared'
import type { Hono } from 'hono'

const ADMIN_BOT_STATUS_FILTERS = ['running', 'stopped', 'error'] as const

const ADMIN_BOT_SORT_FIELDS = ['updatedAt', 'name', 'owner', 'kernelType', 'status'] as const
export function registerAdminBots(adminHandler: Hono, container: AppContainer) {
  // ── Bots ────────────────────────────────────────
  adminHandler.get('/bots', async (c) => {
    const db = container.resolve('db')
    const mediaService = container.resolve('mediaService')
    const botUsers = alias(users, 'bot_users')
    const ownerUsers = alias(users, 'bot_owner_users')
    const { limit, offset } = adminPagination(c)
    const search = c.req.query('search')?.trim()
    const statusParam = c.req.query('status')
    const sortByParam = c.req.query('sortBy')
    const sortOrderParam = c.req.query('sortOrder')
    const sortBy = isOneOf(sortByParam, ADMIN_BOT_SORT_FIELDS) ? sortByParam : 'updatedAt'
    const sortOrder = isOneOf(sortOrderParam, ADMIN_USER_SORT_ORDERS) ? sortOrderParam : 'desc'
    const direction = sortOrder === 'asc' ? asc : desc
    const effectiveStatus = sql<'running' | 'stopped' | 'error'>`
      CASE
        WHEN ${bots.status} = 'error' THEN 'error'
        WHEN ${bots.status} = 'running'
          AND ${bots.lastHeartbeat} IS NOT NULL
          AND EXTRACT(EPOCH FROM (NOW() - ${bots.lastHeartbeat})) <= 90
        THEN 'running'
        ELSE 'stopped'
      END
    `
    const conditions: SQL[] = []

    if (search) {
      const pattern = `%${search}%`
      const searchCondition = or(
        ilike(botUsers.username, pattern),
        ilike(botUsers.email, pattern),
        ilike(botUsers.displayName, pattern),
        ilike(ownerUsers.username, pattern),
        ilike(ownerUsers.email, pattern),
        ilike(ownerUsers.displayName, pattern),
        ilike(bots.kernelType, pattern),
        sql`${bots.config}->>'description' ILIKE ${pattern}`,
      )
      if (searchCondition) conditions.push(searchCondition)
    }

    if (isOneOf(statusParam, ADMIN_BOT_STATUS_FILTERS)) {
      conditions.push(sql`${effectiveStatus} = ${statusParam}`)
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined
    const orderBy =
      sortBy === 'name'
        ? [
            direction(sql`coalesce(${botUsers.displayName}, ${botUsers.username}, '')`),
            desc(bots.id),
          ]
        : sortBy === 'owner'
          ? [
              direction(sql`coalesce(${ownerUsers.displayName}, ${ownerUsers.username}, '')`),
              desc(bots.id),
            ]
          : sortBy === 'kernelType'
            ? [direction(bots.kernelType), desc(bots.id)]
            : sortBy === 'status'
              ? [direction(effectiveStatus), desc(bots.updatedAt), desc(bots.id)]
              : [direction(bots.updatedAt), desc(bots.id)]

    const baseRows = db
      .select({
        bot: {
          id: bots.id,
          userId: bots.userId,
          ownerId: bots.ownerId,
          kernelType: bots.kernelType,
          oauthAppId: bots.oauthAppId,
          lastHeartbeat: bots.lastHeartbeat,
          totalOnlineSeconds: bots.totalOnlineSeconds,
          createdAt: bots.createdAt,
          updatedAt: bots.updatedAt,
        },
        effectiveStatus,
        botUser: {
          id: botUsers.id,
          email: botUsers.email,
          username: botUsers.username,
          displayName: botUsers.displayName,
          avatarUrl: botUsers.avatarUrl,
        },
        owner: {
          id: ownerUsers.id,
          username: ownerUsers.username,
          displayName: ownerUsers.displayName,
        },
      })
      .from(bots)
      .leftJoin(botUsers, eq(bots.userId, botUsers.id))
      .leftJoin(ownerUsers, eq(bots.ownerId, ownerUsers.id))

    const itemsPromise = (whereClause ? baseRows.where(whereClause) : baseRows)
      .orderBy(...orderBy)
      .limit(limit)
      .offset(offset)

    const countBase = db
      .select({ count: sql<number>`count(*)::int` })
      .from(bots)
      .leftJoin(botUsers, eq(bots.userId, botUsers.id))
      .leftJoin(ownerUsers, eq(bots.ownerId, ownerUsers.id))
    const countPromise = whereClause ? countBase.where(whereClause) : countBase
    const [rows, countResult] = await Promise.all([itemsPromise, countPromise])
    const responseBots = rows.map((row) => ({
      ...row.bot,
      status: row.effectiveStatus,
      botUser: row.botUser?.id
        ? {
            ...row.botUser,
            avatarUrl: resolveIdentityImage(mediaService, row.botUser.avatarUrl),
          }
        : null,
      owner: row.owner?.id ? row.owner : null,
    }))

    return c.json(adminPage(responseBots, Number(countResult[0]?.count ?? 0), limit, offset))
  })

  adminHandler.delete('/bots/:id', async (c) => {
    const botService = container.resolve('botService')
    const id = c.req.param('id')
    await botService.delete(id)
    return c.json({ ok: true })
  })
}
