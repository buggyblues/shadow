import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import type { Database } from '../../../db'
import { HostedAppError, hostedAppInput, hostedAppQuery } from '../../../lib/hosted-app-contract'
import { playerHeaders } from '../../../lib/hosted-player'
import { MiB } from '../../../lib/workspace-limits'
import { WorkspaceStorageError } from '../../../lib/workspace-objects'
import { createRateLimitMiddleware } from '../../../middleware/rate-limit.middleware'
import {
  changeRelease,
  createRelease,
  getRelease,
  listReleases,
  playRelease,
} from '../services/hosted-apps'

const uuid = z
  .string()
  .uuid()
  .transform((s) => s.toLowerCase())
function session(c: Context) {
  const value = c.get('platformAccount')
  if (!value) throw new HostedAppError(401, 'AUTHENTICATION_REQUIRED')
  return value
}
export function createHostedAppsHandler(db: Database) {
  const app = new Hono()
  app.onError((error, c) => {
    if (error instanceof HostedAppError) return c.json({ code: error.code }, error.status)
    if (error instanceof WorkspaceStorageError) return c.json({ code: 'STORAGE_UNAVAILABLE' }, 503)
    if (error instanceof z.ZodError) return c.json({ code: 'INVALID_REQUEST' }, 400)
    throw error
  })
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store')
    if (!['GET', 'HEAD'].includes(c.req.method)) session(c)
    await next()
  })
  const writes = createRateLimitMiddleware({
    namespace: 'hosted-app-writes',
    windowMs: 60000,
    limit: 30,
    keyGenerator: (c) => session(c).userId,
  })
  app.get('/', async (c) =>
    c.json(await listReleases(db, session(c).userId, hostedAppQuery.parse(c.req.query()))),
  )
  app.post(
    '/',
    writes,
    bodyLimit({ maxSize: 12 * MiB, onError: (c) => c.json({ code: 'INPUT_TOO_LARGE' }, 413) }),
    async (c) => {
      if (c.req.header('content-type')?.split(';')[0]?.trim() !== 'application/json')
        return c.json({ code: 'INVALID_REQUEST' }, 415)
      const input = hostedAppInput.parse(await c.req.json().catch(() => null))
      return c.json(await createRelease(db, session(c), input), 201)
    },
  )
  app.get('/:id', async (c) =>
    c.json(await getRelease(db, uuid.parse(c.req.param('id')), c.get('platformAccount')?.userId)),
  )
  app.post('/:id/publish', writes, async (c) =>
    c.json(await changeRelease(db, session(c), uuid.parse(c.req.param('id')), 'publish')),
  )
  app.delete('/:id', writes, async (c) => {
    await changeRelease(db, session(c), uuid.parse(c.req.param('id')), 'revoke')
    return c.body(null, 204)
  })
  app.get('/:id/play', async (c) => {
    if (
      c.req.header('sec-fetch-dest') !== 'iframe' ||
      c.req.header('sec-fetch-site') !== 'same-origin'
    )
      return c.json({ code: 'EMBED_REQUIRED' }, 403)
    const html = await playRelease(
      db,
      uuid.parse(c.req.param('id')),
      c.get('platformAccount')?.userId,
    )
    // Some Node adapters add Content-Length to the supplied headers object.
    // Each response must own its headers, especially when switching games.
    return new Response(html, { headers: { ...playerHeaders } })
  })
  return app
}
