import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import type { AppContainer } from '../../bootstrap/services'
import type {
  AdminUserSortBy,
  AdminUserSortOrder,
  AdminUserStatusFilter,
} from '../identity/data/user.dao'
import { createActorContext } from '../../security/actor-context'
import {
  ADMIN_USER_SORT_ORDERS,
  adminPage,
  adminPagination,
  isOneOf,
  resolveIdentityImage,
} from './shared'
import type { Hono } from 'hono'

const ADMIN_USER_STATUS_FILTERS = ['online', 'idle', 'dnd', 'offline'] as const

const ADMIN_USER_SORT_FIELDS = ['createdAt', 'username', 'email', 'status'] as const
export function registerAdminUsers(adminHandler: Hono, container: AppContainer) {
  // ── Users ─────────────────────────────────────────
  adminHandler.get('/users', async (c) => {
    const adminUseCase = container.resolve('adminUseCase')
    const mediaService = container.resolve('mediaService')
    const { limit, offset } = adminPagination(c)
    const statusParam = c.req.query('status')
    const sortByParam = c.req.query('sortBy')
    const sortOrderParam = c.req.query('sortOrder')
    const typeParam = c.req.query('type')
    const result = await adminUseCase.getUsers({
      ctx: createActorContext(c.get('actor')),
      limit,
      offset,
      search: c.req.query('search'),
      status: isOneOf(statusParam, ADMIN_USER_STATUS_FILTERS)
        ? (statusParam as AdminUserStatusFilter)
        : undefined,
      isBot: typeParam === 'bot' ? true : typeParam === 'user' ? false : undefined,
      sortBy: isOneOf(sortByParam, ADMIN_USER_SORT_FIELDS)
        ? (sortByParam as AdminUserSortBy)
        : undefined,
      sortOrder: isOneOf(sortOrderParam, ADMIN_USER_SORT_ORDERS)
        ? (sortOrderParam as AdminUserSortOrder)
        : undefined,
    })
    const responseUsers = result.items.map((u: Record<string, unknown>) => ({
      id: u.id,
      email: u.email,
      username: u.username,
      displayName: u.displayName,
      avatarUrl: resolveIdentityImage(mediaService, u.avatarUrl),
      status: u.status,
      isBot: u.isBot,
      createdAt: u.createdAt,
    }))

    return c.json(adminPage(responseUsers, result.total, result.limit, result.offset))
  })

  adminHandler.patch(
    '/users/:id',
    zValidator(
      'json',
      z
        .object({
          displayName: z.string().max(64).optional(),
          status: z.enum(['online', 'idle', 'dnd', 'offline']).optional(),
        })
        .strict()
        .refine((data) => Object.keys(data).length > 0),
    ),
    async (c) => {
      const adminUseCase = container.resolve('adminUseCase')
      const id = c.req.param('id')
      const input = c.req.valid('json')
      const user = await adminUseCase.updateUser({
        ctx: createActorContext(c.get('actor')),
        userId: id,
        data: input,
      })
      if (!user) return c.json({ code: 'USER_NOT_FOUND' }, 404)
      return c.json({
        id: user.id,
        username: user.username,
        email: user.email,
        displayName: user.displayName,
        avatarUrl: resolveIdentityImage(container.resolve('mediaService'), user.avatarUrl),
        status: user.status,
        isBot: user.isBot,
        isAdmin: user.isAdmin,
        economyStatus: user.economyStatus,
        suspendedAt: user.suspendedAt,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
      })
    },
  )
}
