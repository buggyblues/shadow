import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../../bootstrap/services'
import { authMiddleware } from '../../../middleware/auth.middleware'

const contentKindSchema = z.enum(['image', 'html', 'pdf', 'file', 'voice', 'card'])
const subscriptionStatusSchema = z.enum(['active', 'paused'])
const digestModeSchema = z.enum(['realtime', 'daily', 'none'])
const eventStateSchema = z.enum(['seen', 'opened', 'saved', 'hidden', 'dismissed'])

const channelParam = zValidator('param', z.object({ channelId: z.string().uuid() }))
const subscriptionParam = zValidator(
  'param',
  z.object({
    contentSubscriptionId: z.string().refine(
      (id) =>
        z
          .string()
          .uuid()
          .safeParse(id.replace(/^default:/, '')).success,
    ),
  }),
)
const feedQuery = z.object({
  serverId: z.string().uuid().optional(),
  channelId: z.string().uuid().optional(),
  unreadOnly: z.enum(['true', 'false']).optional(),
  sort: z.enum(['latest', 'recommended']).optional(),
  limit: z.coerce.number().int().positive().max(50).optional(),
  cursor: z.string().min(1).max(512).optional(),
  kinds: z.string().max(100).optional(),
})

const updateSubscriptionSchema = z.object({
  status: subscriptionStatusSchema.optional(),
  includeKinds: z.array(contentKindSchema).max(6).optional(),
  excludeMimeTypes: z.array(z.string().min(1).max(120)).max(40).optional(),
  minAttachmentSize: z.number().int().min(0).nullable().optional(),
  maxAttachmentSize: z.number().int().min(0).nullable().optional(),
  pushEnabled: z.boolean().optional(),
  digestMode: digestModeSchema.optional(),
  lastReadAt: z.string().datetime().nullable().optional(),
  resetRules: z.boolean().optional(),
})

const updateDefaultPreferencesSchema = z.object({
  includeKinds: z.array(contentKindSchema).min(1).max(6).optional(),
  pushEnabled: z.boolean().optional(),
  digestMode: digestModeSchema.optional(),
})

const feedEventSchema = z.object({
  state: eventStateSchema,
  lastPosition: z.record(z.string(), z.unknown()).nullable().optional(),
})

const readScopeSchema = z
  .object({
    feedItemId: z.string().uuid().optional(),
    channelId: z.string().uuid().optional(),
    serverId: z.string().uuid().optional(),
    all: z.boolean().optional(),
  })
  .refine((value) => Boolean(value.feedItemId || value.channelId || value.serverId || value.all), {
    message: 'Provide feedItemId, channelId, serverId, or all=true',
  })

function parseKinds(raw?: string) {
  if (!raw) return undefined
  const values = raw
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
  if (values.length === 0) return undefined
  const parsed = z.array(contentKindSchema).max(6).safeParse(values)
  return parsed.success ? parsed.data : null
}

export function createContentFeedHandler(container: AppContainer) {
  const handler = new Hono()

  handler.use('*', authMiddleware)

  handler.get(
    '/content-subscriptions',
    zValidator('query', feedQuery.pick({ serverId: true })),
    async (c) => {
      const user = c.get('user')
      const contentFeedService = container.resolve('contentFeedService')
      return c.json(
        await contentFeedService.listSubscriptions({
          userId: user.userId,
          serverId: c.req.query('serverId'),
        }),
      )
    },
  )

  handler.get('/content-subscriptions/defaults', async (c) => {
    const user = c.get('user')
    const contentFeedService = container.resolve('contentFeedService')
    return c.json(await contentFeedService.getDefaultPreferences(user.userId))
  })

  handler.patch(
    '/content-subscriptions/defaults',
    zValidator('json', updateDefaultPreferencesSchema),
    async (c) => {
      const user = c.get('user')
      const input = c.req.valid('json')
      const contentFeedService = container.resolve('contentFeedService')
      return c.json(await contentFeedService.updateDefaultPreferences(user.userId, input))
    },
  )

  handler.get('/channels/:channelId/content-subscription', channelParam, async (c) => {
    const user = c.get('user')
    const channelId = c.req.param('channelId')
    const contentFeedService = container.resolve('contentFeedService')
    const result = await contentFeedService.getChannelSubscription({
      userId: user.userId,
      channelId,
    })
    if (!result && c.get('firstPartyBusiness'))
      return c.json({ code: 'CHANNEL_NOT_SUBSCRIBABLE' }, 400)
    return c.json(result)
  })

  handler.post('/channels/:channelId/content-subscription', channelParam, async (c) => {
    const user = c.get('user')
    const channelId = c.req.param('channelId')
    const contentFeedService = container.resolve('contentFeedService')
    return c.json(
      await contentFeedService.subscribeChannel({ userId: user.userId, channelId }),
      201,
    )
  })

  handler.patch(
    '/content-subscriptions/:contentSubscriptionId',
    subscriptionParam,
    zValidator('json', updateSubscriptionSchema),
    async (c) => {
      const user = c.get('user')
      const id = c.req.param('contentSubscriptionId')
      const input = c.req.valid('json')
      const contentFeedService = container.resolve('contentFeedService')
      return c.json(await contentFeedService.updateSubscription(user.userId, id, input))
    },
  )

  handler.delete('/content-subscriptions/:contentSubscriptionId', subscriptionParam, async (c) => {
    const user = c.get('user')
    const id = c.req.param('contentSubscriptionId')
    const contentFeedService = container.resolve('contentFeedService')
    return c.json(await contentFeedService.deleteSubscription(user.userId, id))
  })

  handler.get('/content-feed', zValidator('query', feedQuery), async (c) => {
    const user = c.get('user')
    const contentFeedService = container.resolve('contentFeedService')
    const mediaService = container.resolve('mediaService')
    const query = c.req.valid('query')
    const cursor = query.cursor && contentFeedService.decodeCursor(query.cursor)
    if (
      query.cursor &&
      (!cursor ||
        !z.string().uuid().safeParse(cursor.id).success ||
        (query.sort === 'recommended' && !Number.isSafeInteger(cursor.score)))
    ) {
      return c.json({ code: 'INVALID_FEED_CURSOR' }, 400)
    }
    const kinds = parseKinds(query.kinds)
    if (kinds === null) return c.json({ code: 'INVALID_CONTENT_KIND' }, 400)
    const feed = await contentFeedService.listFeed({
      ...query,
      userId: user.userId,
      kinds,
      unreadOnly: query.unreadOnly === 'true',
    })
    return c.json({
      ...feed,
      items: feed.items.map((item) => ({
        ...item,
        author: { ...item.author, avatarUrl: mediaService.resolveAvatarUrl(item.author.avatarUrl) },
        server: {
          ...item.server,
          iconUrl: mediaService.resolveAvatarUrl(item.server.iconUrl),
        },
      })),
    })
  })

  handler.post(
    '/content-feed/:feedItemId/events',
    zValidator('param', z.object({ feedItemId: z.string().uuid() })),
    zValidator('json', feedEventSchema),
    async (c) => {
      const user = c.get('user')
      const feedItemId = c.req.param('feedItemId')
      const input = c.req.valid('json')
      const contentFeedService = container.resolve('contentFeedService')
      return c.json(
        await contentFeedService.recordEvent({
          userId: user.userId,
          feedItemId,
          state: input.state,
          lastPosition: input.lastPosition,
        }),
      )
    },
  )

  handler.post('/content-feed/read-scope', zValidator('json', readScopeSchema), async (c) => {
    const user = c.get('user')
    const input = c.req.valid('json')
    const contentFeedService = container.resolve('contentFeedService')
    return c.json(await contentFeedService.markReadScope({ userId: user.userId, ...input }))
  })

  return handler
}
