import { zValidator } from '@hono/zod-validator'
import type { AppContainer } from '../../../bootstrap/services'
import { createChannelSchema } from '../validation/channel.schema'
import { channelTools } from './tools'
import type { Hono } from 'hono'

export function registerChannelCommunity(channelHandler: Hono, container: AppContainer) {
  const { resolveServerId, emitChannelEventToServerMembers } = channelTools(container)

  // POST /api/servers/:serverId/channels
  channelHandler.post(
    '/servers/:serverId/channels',
    zValidator('json', createChannelSchema),
    async (c) => {
      const channelService = container.resolve('channelService')
      const serverId = await resolveServerId(c.req.param('serverId'))
      const input = c.req.valid('json')
      const channel = await channelService.create(serverId, input, c.get('actor'))

      await emitChannelEventToServerMembers('channel:created', channel, channel)
      return c.json(channel, 201)
    },
  )

  // GET /api/servers/:serverId/channels
  channelHandler.get('/servers/:serverId/channels', async (c) => {
    const channelService = container.resolve('channelService')
    const serverId = await resolveServerId(c.req.param('serverId'))
    const channels = await channelService.getByServerIdForUser(serverId, c.get('actor'))
    return c.json(channels)
  })
}
