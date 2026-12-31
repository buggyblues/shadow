import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import type { Database } from '../../../db'
import { createRateLimitMiddleware } from '../../../middleware/rate-limit.middleware'
import {
  acknowledgeNotifications,
  listNotifications,
  notificationSources,
  type Sources,
} from '../services/notification-center'
import { inboxToken, openInboxToken } from '../services/notification-center-tokens'

const page = z
  .object({
    limit: z
      .string()
      .regex(/^(?:[0-9]|[1-4][0-9]|50)$/)
      .default('20')
      .transform(Number),
    unreadOnly: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    cursor: inboxToken.optional(),
  })
  .strict()
  .refine((v) => v.limit > 0 || !v.cursor)
const single = z.object({}).strict()
const bulk = z.object({ through: inboxToken }).strict()
const auth = { code: 'AUTHENTICATION_REQUIRED' }
const invalid = { code: 'INVALID_REQUEST' }
const unavailable = { code: 'NOTIFICATION_CENTER_UNAVAILABLE' }

export function createNotificationCenterHandler(db: Database) {
  const app = new Hono()
  let sources: Sources | undefined
  app.onError((error, c) => {
    // Driver errors can carry private query values in their message.
    console.error('Notification center request failed', error.name)
    return c.json(unavailable, 503)
  })
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store')
    if (!c.get('platformAccount')) return c.json(auth, 401)
    if (
      c.req.method === 'PUT' &&
      c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json'
    )
      return c.json(invalid, 415)
    await next()
  })
  app.use('*', bodyLimit({ maxSize: 1024, onError: (c) => c.json(invalid, 413) }))
  app.use(
    '*',
    createRateLimitMiddleware({
      namespace: 'notification-center',
      windowMs: 60000,
      limit: 180,
      keyGenerator: (c) => c.get('platformAccount')!.userId,
    }),
  )
  app.use('*', async (c, next) => {
    if (!sources?.project || !sources.community || !sources.account || !sources.invitations)
      sources = await notificationSources(db)
    if (!sources?.project && !sources?.community && !sources?.account)
      return c.json(unavailable, 503)
    await next()
  })
  app.get('/', async (c) => {
    const input = page.safeParse(c.req.query())
    if (!input.success || Object.values(c.req.queries()).some((values) => values.length !== 1))
      return c.json(invalid, 400)
    const session = c.get('platformAccount')!
    const { limit, unreadOnly, cursor } = input.data
    const before = cursor
      ? openInboxToken(session, unreadOnly ? 'unread' : 'all', cursor)
      : undefined
    if (cursor && !before) return c.json(invalid, 400)
    const response = await listNotifications(db, session, sources!, { limit, unreadOnly, before })
    return response ? c.json(response) : c.json(auth, 401)
  })
  const read = async (c: Context, scope: { id: string } | { through: string }) => {
    const response = await acknowledgeNotifications(db, c.get('platformAccount')!, sources!, scope)
    if (response === undefined) return c.json(auth, 401)
    if (response === null) return c.json({ code: 'NOTIFICATION_UNAVAILABLE' }, 404)
    return c.json(response)
  }
  app.put('/:id/read', async (c) => {
    const key = z.string().uuid().safeParse(c.req.param('id'))
    if (!key.success || !single.safeParse(await c.req.json().catch(() => null)).success)
      return c.json(invalid, 400)
    return read(c, { id: key.data })
  })
  app.put('/read-all', async (c) => {
    const input = bulk.safeParse(await c.req.json().catch(() => null))
    if (!input.success) return c.json(invalid, 400)
    const through = openInboxToken(c.get('platformAccount')!, 'watermark', input.data.through)
    if (!through) return c.json(invalid, 400)
    return read(c, { through })
  })
  return app
}
