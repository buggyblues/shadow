import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import type { Database } from '../../../db'
import {
  AppProblem,
  appId,
  appQuery,
  changeComputerApp,
  createComputerApp,
} from '../../../lib/computer-apps'
import { WorkspaceStorageError } from '../../../lib/workspace-objects'
import { openComputerApp } from '../services/computer-app-access'
import type { AppRuntime } from '../services/computer-app-runtime'
import {
  getApp,
  linkedAppProjects,
  listComputerApps,
  writeComputerApp,
} from '../services/computer-apps'

export function computerAppHandler(
  db: Database,
  runtime: AppRuntime,
  enabled: (owner: string) => boolean,
) {
  const h = new Hono()
  const invalid = { error: 'invalid_request' }
  h.use('*', bodyLimit({ maxSize: 65536 }))
  h.use('*', async (c, next) => {
    c.header('Cache-Control', 'private,no-store')
    if (!c.get('platformAccount')) return c.json({ error: 'unauthenticated' }, 401)
    await next()
  })
  h.onError((err, c) => {
    if (err instanceof AppProblem) return c.json({ error: err.code }, err.status)
    if (err instanceof WorkspaceStorageError) return c.json({ error: 'storage_error' }, 503)
    return c.json({ error: 'application_unavailable' }, 503)
  })
  // Membership gives launch access only. Do not pass the publishing check for
  // another account just because it can use one of the owner's applications.
  h.get('/:appId/open', (c) =>
    openComputerApp(db, runtime, enabled, c.req.param('appId'), c.get('platformAccount')!),
  )
  h.post('/:appId/open', async (c) => {
    if (
      c.req.header('content-type')?.split(';')[0]?.trim() !== 'application/json' ||
      !z
        .object({})
        .strict()
        .safeParse(await c.req.json().catch(() => null)).success
    )
      return c.json(invalid, 400)
    return openComputerApp(
      db,
      runtime,
      enabled,
      c.req.param('appId'),
      c.get('platformAccount')!,
      'isolated',
    )
  })
  h.use('*', async (c, next) => {
    const user = c.get('platformAccount')!.userId
    if (!runtime.enabled(user)) return c.json({ error: 'publishing_disabled' }, 403)
    await next()
  })
  h.get('/', async (c) => {
    const query = appQuery.safeParse(c.req.query())
    if (!query.success) return c.json(invalid, 400)
    return c.json(await listComputerApps(db, runtime, c.get('platformAccount')!.userId, query.data))
  })
  h.get('/projects/:computerId', async (c) => {
    const id = appId.safeParse(c.req.param('computerId'))
    const query = (c.req.query('q') ?? '').trim()
    if (!id.success || query.length > 150 || query.includes('\x00')) return c.json(invalid, 400)
    return c.json({
      items: await linkedAppProjects(db, c.get('platformAccount')!.userId, id.data, query),
    })
  })
  h.get('/:appId', async (c) => {
    const id = appId.safeParse(c.req.param('appId'))
    if (!id.success) return c.json(invalid, 400)
    return c.json(await getApp(db, runtime, c.get('platformAccount')!.userId, id.data))
  })
  h.get('/:appId/logs', async (c) => {
    const id = appId.safeParse(c.req.param('appId')),
      user = c.get('platformAccount')!.userId
    if (!id.success) return c.json(invalid, 400)
    if (!enabled(user)) return c.json({ error: 'publishing_disabled' }, 403)
    const app = await getApp(db, runtime, user, id.data)
    const record = app.version
      ? await runtime.call(user, id.data, 'logs', { version: app.version })
      : null
    return c.json({
      generation: app.generation,
      version: app.version,
      issue: app.issue,
      output: record?.logs === '[private environment]' ? '' : (record?.logs ?? ''),
      private: record?.logs === '[private environment]',
    })
  })
  h.post('/', async (c) => {
    const user = c.get('platformAccount')!.userId
    if (!enabled(user)) return c.json({ error: 'publishing_disabled' }, 403)
    const parsed = createComputerApp
      .extend({ computerId: appId })
      .safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json(invalid, 400)
    const { computerId, ...input } = parsed.data
    return c.json(await writeComputerApp(db, runtime, user, computerId, input), 202)
  })
  h.post('/:appId', async (c) => {
    const user = c.get('platformAccount')!.userId
    const id = appId.safeParse(c.req.param('appId'))
    const parsed = changeComputerApp.safeParse(await c.req.json().catch(() => null))
    if (!id.success || !parsed.success) return c.json(invalid, 400)
    if (!enabled(user) && !['stop', 'delete', 'unbind'].includes(parsed.data.action))
      return c.json({ error: 'publishing_disabled' }, 403)
    return c.json(await writeComputerApp(db, runtime, user, id.data, parsed.data), 202)
  })
  return h
}
