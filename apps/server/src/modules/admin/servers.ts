import { zValidator } from '@hono/zod-validator'
import { sql } from 'drizzle-orm'
import type { AppContainer } from '../../bootstrap/services'
import type { ServerDao } from '../community/data/server.dao'
import { servers as serversTable } from '../../db/schema'
import { createActorContext } from '../../security/actor-context'
import { updateServerSchema } from '../community/validation/server.schema'
import { adminPage, adminPagination } from './shared'
import type { Hono } from 'hono'

export function registerAdminServers(adminHandler: Hono, container: AppContainer) {
  // ── Servers ───────────────────────────────────────
  adminHandler.get('/servers', async (c) => {
    const adminUseCase = container.resolve('adminUseCase')
    const { limit, offset } = adminPagination(c)
    const servers = await adminUseCase.getServers({
      ctx: createActorContext(c.get('actor')),
      limit,
      offset,
    })
    const db = container.resolve('db')
    const countResult = await db.select({ count: sql<number>`count(*)::int` }).from(serversTable)
    return c.json(adminPage(servers, Number(countResult[0]?.count ?? 0), limit, offset))
  })

  // Server detail — get a single server by ID
  adminHandler.get('/servers/:id', async (c) => {
    const adminUseCase = container.resolve('adminUseCase')
    const id = c.req.param('id')
    const result = await adminUseCase.getServer({
      ctx: createActorContext(c.get('actor')),
      serverId: id,
    })
    if (!result.ok) return c.json({ ok: false, error: result.error }, 404)
    return c.json(result.server)
  })

  // Channels for a specific server
  adminHandler.get('/servers/:id/channels', async (c) => {
    const adminUseCase = container.resolve('adminUseCase')
    const serverId = c.req.param('id')
    const { limit, offset } = adminPagination(c)
    const chs = await adminUseCase.getServerChannels({
      ctx: createActorContext(c.get('actor')),
      serverId,
      limit,
      offset,
    })
    return c.json(adminPage(chs.items, chs.total, limit, offset))
  })

  // Messages for a specific channel (admin)
  adminHandler.get('/servers/:serverId/channels/:channelId/messages', async (c) => {
    const adminUseCase = container.resolve('adminUseCase')
    const channelId = c.req.param('channelId')
    const { limit } = adminPagination(c)
    const cursor = c.req.query('cursor')
    const msgs = await adminUseCase.getChannelMessages({
      ctx: createActorContext(c.get('actor')),
      serverId: c.req.param('serverId'),
      channelId,
      limit,
      cursor,
    })
    return c.json(msgs)
  })

  // Update server settings (admin)
  adminHandler.patch('/servers/:id', zValidator('json', updateServerSchema), async (c) => {
    const adminUseCase = container.resolve('adminUseCase')
    const id = c.req.param('id')
    const input = c.req.valid('json')
    const result = await adminUseCase.updateServer({
      ctx: createActorContext(c.get('actor')),
      serverId: id,
      data: input as Parameters<ServerDao['update']>[1],
    })
    if (!result.ok) return c.json({ ok: false, error: result.error }, 404)
    return c.json(result.server)
  })

  adminHandler.delete('/servers/:id', async (c) => {
    const adminUseCase = container.resolve('adminUseCase')
    const id = c.req.param('id')
    await adminUseCase.deleteServer({
      ctx: createActorContext(c.get('actor')),
      serverId: id,
    })
    return c.json({ ok: true })
  })
}
