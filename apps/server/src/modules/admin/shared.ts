import type { Context } from 'hono'
import { apiError } from '../../lib/api-error'
import { resolveAvatarUrl } from '../../lib/avatar-url'

export const ADMIN_USER_SORT_ORDERS = ['asc', 'desc'] as const

function pageNumber(
  c: Context,
  name: 'limit' | 'offset',
  fallback: number,
  minimum: number,
  maximum: number,
) {
  const values = c.req.queries(name)
  if (!values?.length) return fallback
  const text = values[0] ?? ''
  const value = Number(text)
  if (values.length !== 1 || !/^\d+$/.test(text) || value < minimum || value > maximum)
    throw apiError('INVALID_PAGINATION')
  return value
}

export function adminPagination(c: Context, defaultLimit = 50) {
  return {
    limit: pageNumber(c, 'limit', defaultLimit, 1, 200),
    offset: pageNumber(c, 'offset', 0, 0, 2147483647),
  }
}

export function adminPage<T>(items: T[], total: number, limit: number, offset: number) {
  const next = offset + items.length
  return { items, total, limit, offset, nextOffset: items.length > 0 && next < total ? next : null }
}

export function isOneOf<T extends readonly string[]>(
  value: string | undefined,
  options: T,
): value is T[number] {
  return !!value && (options as readonly string[]).includes(value)
}

export function resolveIdentityImage(
  mediaService: Parameters<typeof resolveAvatarUrl>[0],
  value: unknown,
): string | null {
  return resolveAvatarUrl(mediaService, typeof value === 'string' ? value : null)
}
