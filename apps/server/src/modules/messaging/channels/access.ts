import type { AppContainer } from '../../../bootstrap/services'
import { channelTools } from './tools'
import type { Hono } from 'hono'

export function registerChannelAccess(channelHandler: Hono, container: AppContainer) {
  const { getAccessStatus, publicAccessStatus } = channelTools(container)

  // GET /api/channels/:id
  channelHandler.get('/channels/:id', async (c) => {
    const channelService = container.resolve('channelService')
    const id = c.req.param('id')
    const access = await getAccessStatus(id, c.get('user').userId)
    if (!access.canAccess) {
      return c.json({ ok: false, error: 'Not a member of this channel' }, 403)
    }
    const channel =
      access.channel.kind === 'dm'
        ? await channelService.getDirectChannelById(id, c.get('user').userId)
        : await channelService.getById(id)
    return c.json(channel)
  })

  // GET /api/channels/:id/access — access gate status for private-channel mentions/deep links
  channelHandler.get('/channels/:id/access', async (c) => {
    const id = c.req.param('id')
    const userId = c.get('user').userId
    const access = await getAccessStatus(id, userId)
    return c.json(publicAccessStatus(access))
  })
}
