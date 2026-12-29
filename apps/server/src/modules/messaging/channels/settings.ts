import { zValidator } from '@hono/zod-validator'
import type { AppContainer } from '../../../bootstrap/services'
import { channelPositionsSchema, updateChannelSchema } from '../validation/channel.schema'
import { channelTools } from './tools'
import type { Hono } from 'hono'

export function registerChannelSettings(channelHandler: Hono, container: AppContainer) {
  const { resolveServerId, emitChannelEventToServerMembers, getSlashCommandsForChannel } =
    channelTools(container)

  // GET /api/channels/:id/slash-commands — commands registered by Bots in this channel
  channelHandler.get('/channels/:id/slash-commands', async (c) => {
    const id = c.req.param('id')
    const requesterId = c.get('user').userId

    try {
      return c.json(await getSlashCommandsForChannel(id, requesterId))
    } catch (err) {
      const status = (err as { status?: number }).status ?? 500
      return c.json({ ok: false, error: (err as Error).message }, status as 403 | 404 | 500)
    }
  })

  // PATCH /api/channels/:id
  channelHandler.patch('/channels/:id', zValidator('json', updateChannelSchema), async (c) => {
    const channelService = container.resolve('channelService')
    const id = c.req.param('id')
    const input = c.req.valid('json')
    const channel = await channelService.update(id, input, c.get('actor'))
    await emitChannelEventToServerMembers('channel:updated', channel, channel)
    return c.json(channel)
  })

  // DELETE /api/channels/:id
  channelHandler.delete('/channels/:id', async (c) => {
    const channelService = container.resolve('channelService')
    const id = c.req.param('id')
    const channel = await channelService.getById(id)
    await channelService.delete(id, c.get('actor'))
    await emitChannelEventToServerMembers('channel:deleted', channel, {})
    return c.json({ ok: true })
  })

  // PATCH /api/servers/:serverId/channels/positions
  channelHandler.patch(
    '/servers/:serverId/channels/positions',
    zValidator('json', channelPositionsSchema),
    async (c) => {
      const channelService = container.resolve('channelService')
      const serverId = await resolveServerId(c.req.param('serverId'))
      const { positions } = c.req.valid('json')
      const channels = await channelService.updatePositions(serverId, positions, c.get('actor'))
      return c.json(channels)
    },
  )
}
