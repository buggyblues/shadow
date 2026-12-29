import { zValidator } from '@hono/zod-validator'
import type { Hono } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../bootstrap/services'
import { apiError } from '../../lib/api-error'
import { pageQuery } from '../../lib/economy-input'

const selection = pageQuery.extend({
  channelId: z.string().uuid(),
  keyword: z.string().trim().max(120).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
})
export function registerShopProductPicker(h: Hono, container: AppContainer) {
  h.get('/commerce/product-picker', zValidator('query', selection), async (c) => {
    const userId = c.get('user').userId
    const query = c.req.valid('query')
    const channel = await container
      .resolve('channelAccessService')
      .assertCanSend(query.channelId, userId)
    if (channel.kind === 'project' || channel.type !== 'text')
      throw apiError('CHANNEL_NOT_FOUND', 404)
    const peerId = channel.dmUserAId === userId ? channel.dmUserBId : channel.dmUserAId
    const scope =
      channel.kind === 'dm' && peerId
        ? { kind: 'dm' as const, peerId }
        : channel.kind === 'server' && channel.serverId
          ? { kind: 'channel' as const, serverId: channel.serverId }
          : null
    if (!scope) throw apiError('CHANNEL_NOT_FOUND', 404)
    return c.json(
      await container.resolve('commerceCardService').choices({ ...query, userId, scope }),
    )
  })
}
