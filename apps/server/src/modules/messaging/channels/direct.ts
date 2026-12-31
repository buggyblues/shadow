import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import type { AppContainer } from '../../../bootstrap/services'
import type { Hono } from 'hono'

export function registerChannelDirect(channelHandler: Hono, container: AppContainer) {
  // POST /api/channels/dm
  channelHandler.post(
    '/channels/dm',
    zValidator('json', z.object({ userId: z.string().uuid().toLowerCase() })),
    async (c) => {
      const userDao = container.resolve('userDao')
      const channelService = container.resolve('channelService')
      const peerUserId = c.req.valid('json').userId
      const user = c.get('user')
      const peer = await userDao.findById(peerUserId)
      if (!peer) return c.json({ ok: false, error: 'User not found' }, 404)
      if (peer.isBot) {
        const agentDao = container.resolve('agentDao')
        const rentalService = container.resolve('rentalService')
        const agent = await agentDao.findByUserId(peerUserId)
        if (!agent) return c.json({ ok: false, error: 'Bot not found' }, 404)
        if (!(await rentalService.botChatAccess(agent, user.userId)).canChat) {
          return c.json(
            { ok: false, error: 'Only the Bot owner or active tenant can DM this Bot' },
            403,
          )
        }
      }
      const { channel, created } = await channelService.getOrCreateDirectChannel(
        user.userId,
        peerUserId,
      )
      if (peer.isBot) {
        try {
          const io = container.resolve('io')
          io.to(`user:${peerUserId}`).emit('channel:member-added', {
            channelId: channel.id,
            created,
          })
        } catch {
          /* non-critical */
        }
      }
      return c.json(channel, 201)
    },
  )

  // GET /api/channels/dm
  channelHandler.get('/channels/dm', async (c) => {
    const channelService = container.resolve('channelService')
    const user = c.get('user')
    return c.json(await channelService.listDirectChannels(user.userId))
  })
}
