import type { AppContainer } from '../../../bootstrap/services'
import { channelTools } from './tools'
import type { Hono } from 'hono'

export function registerChannelArchive(channelHandler: Hono, container: AppContainer) {
  const { resolveServerId, emitChannelEventToServerMembers } = channelTools(container)

  // POST /api/channels/:id/archive — archive a channel
  channelHandler.post('/channels/:id/archive', async (c) => {
    const channelService = container.resolve('channelService')
    const id = c.req.param('id')
    const body = await c.req.json<{ reason?: string }>().catch(() => ({}) as { reason?: string })
    const channel = await channelService.archive(id, c.get('actor'), body.reason)
    await emitChannelEventToServerMembers('channel:updated', channel, channel)

    return c.json({ ok: true, channel })
  })

  // POST /api/channels/:id/unarchive — unarchive a channel
  channelHandler.post('/channels/:id/unarchive', async (c) => {
    const channelService = container.resolve('channelService')
    const id = c.req.param('id')
    const channel = await channelService.unarchive(id, c.get('actor'))
    await emitChannelEventToServerMembers('channel:updated', channel, channel)

    return c.json({ ok: true, channel })
  })

  // GET /api/servers/:serverId/channels/archived — list archived channels
  channelHandler.get('/servers/:serverId/channels/archived', async (c) => {
    const channelService = container.resolve('channelService')
    const serverId = await resolveServerId(c.req.param('serverId'))
    const channels = await channelService.getArchivedChannels(serverId, c.get('actor'))
    return c.json(channels)
  })
}
