import { usageSnapshotSchema } from '../validation/usage-snapshot'
import { sessionActor } from '../../../security/actor'
import { patches } from '../validation/policy'
import { requireDevice } from '../../identity/authorization'
import type { BotService } from '../services/bot.service'
import { publicBotMetadata } from '../public-profile'
import { getBotAllowedServerIds } from '../services/bot-access'
import { zValidator } from '@hono/zod-validator'
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../../bootstrap/services'
import { currentActivities } from '../../../infrastructure/activity'
import { authMiddleware } from '../../../middleware/auth.middleware'
import { createBotSchema, updateBotSchema } from '../validation/bot.schema'

// Account-only deployments have no placement provider.
async function placements(container: AppContainer, userId: string) {
  const service = container.resolve<{
    placementMap(id: string): Promise<ReadonlyMap<string, unknown>>
  }>('computerService', { allowUnregistered: true })
  return service?.placementMap(userId)
}

function isUuid(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
}

function botIdOrNotFound(c: any) {
  const id = c.req.param('id')
  return isUuid(id) ? id : null
}

type Bot = NonNullable<Awaited<ReturnType<BotService['getById']>>>
type Profile = NonNullable<Bot['botUser']>

// Project the actual wire shape explicitly even when a caller hydrates a
// Bot from a raw row. A new database column cannot become an API field.
function botInfo(
  agent: Pick<
    Bot,
    | 'id'
    | 'userId'
    | 'enabled'
    | 'ownerId'
    | 'kernelType'
    | 'status'
    | 'config'
    | 'lastHeartbeat'
    | 'totalOnlineSeconds'
    | 'createdAt'
    | 'updatedAt'
  >,
  tenant = false,
) {
  const metadata = publicBotMetadata(agent.config)
  return {
    id: agent.id,
    userId: agent.userId,
    ownerId: agent.ownerId,
    kernelType: agent.kernelType,
    enabled: agent.enabled,
    status: agent.status,
    lastHeartbeat: agent.lastHeartbeat,
    totalOnlineSeconds: agent.totalOnlineSeconds,
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
    config: tenant
      ? metadata
      : {
          ...metadata,
          allowedServerIds: getBotAllowedServerIds(agent.config),
        },
  }
}

function resolveBotIdentityMedia(
  mediaService: { resolveAvatarUrl: (mediaUrl: string | null | undefined) => string | null },
  agent: Omit<Bot, 'owner'> & { owner?: Profile | null },
  tenant = false,
) {
  const identity = (person?: Profile | null) =>
    person
      ? {
          id: person.id,
          username: person.username,
          displayName: person.displayName,
          status: person.status,
          isBot: person.isBot,
          avatarUrl: mediaService.resolveAvatarUrl(person.avatarUrl),
        }
      : person
  return {
    ...botInfo(agent, tenant),
    name: agent.botUser?.displayName ?? agent.botUser?.username,
    botUser: identity(agent.botUser),
    owner: identity(agent.owner),
  }
}

function failure(c: Context, err: unknown) {
  const status = (err as { status?: number })?.status
  if (status && status >= 400 && status < 500 && err instanceof Error)
    return c.json({ ok: false, error: err.message }, status as 400)
  return c.json({ ok: false, error: 'Bot service unavailable' }, status === 503 ? 503 : 500)
}

export function createBotHandler(container: AppContainer) {
  const botHandler = new Hono()

  botHandler.use('*', authMiddleware)

  botHandler.get('/', async (c) => {
    const botService = container.resolve('botService')
    const mediaService = container.resolve('mediaService')
    const userId = c.get('user').userId
    const firstParty = c.get('firstPartyBusiness')
    const leases =
      !firstParty && c.req.query('includeRentals') === 'true'
        ? await container.resolve('rentalService').getActiveTenantBots(userId)
        : []
    const result = await botService.listWithProfiles(
      userId,
      leases.map((row) => row.agent),
    )
    if (firstParty)
      return c.json(result.map((agent) => resolveBotIdentityMedia(mediaService, agent)))
    if (!result.length) return c.json([])
    const activeContractIds = new Map(leases.map((row) => [row.agent.id, row.contract.id]))
    const [computerPlacements, allListings, activities] = await Promise.all([
      placements(container, userId),
      container.resolve('agentListingDao').findByAgentIds(result.map((agent) => agent.id)),
      currentActivities(result.map((agent) => agent.userId)),
    ])
    const rentedAgentIds = new Set<string>()
    const listedAgentIds = new Set<string>()
    // Map botId → listing status for detailed display
    const agentListingStatus = new Map<string, { listingId: string; listingStatus: string }>()
    for (const listing of allListings) {
      if (!listing.botId) continue
      // Track any listing (regardless of status) → agentListingStatus
      const existing = agentListingStatus.get(listing.botId)
      // Prefer active > paused > draft > others
      const priority: Record<string, number> = { active: 4, paused: 3, draft: 2 }
      const existingPriority = existing ? (priority[existing.listingStatus] ?? 1) : 0
      const currentPriority = priority[listing.listingStatus] ?? 1
      if (currentPriority > existingPriority) {
        agentListingStatus.set(listing.botId, {
          listingId: listing.id,
          listingStatus: listing.listingStatus,
        })
      }
      if (listing.listingStatus === 'active') listedAgentIds.add(listing.botId)
      if (listing.isRented) rentedAgentIds.add(listing.botId)
    }

    return c.json(
      result.map((agent) => {
        const tenant = agent.ownerId !== userId
        return {
          ...resolveBotIdentityMedia(mediaService, agent, tenant),
          currentActivity: activities.get(agent.userId) ?? null,
          accessRole: tenant ? 'tenant' : 'owner',
          activeContractId: tenant ? (activeContractIds.get(agent.id) ?? null) : null,
          isListed: listedAgentIds.has(agent.id),
          isRented: rentedAgentIds.has(agent.id),
          listingInfo: tenant ? null : (agentListingStatus.get(agent.id) ?? null),
          placement: tenant ? null : (computerPlacements?.get(agent.id) ?? null),
        }
      }),
    )
  })

  botHandler.post('/', zValidator('json', createBotSchema), async (c) => {
    try {
      const botService = container.resolve('botService')
      const mediaService = container.resolve('mediaService')
      const user = c.get('user')
      const input = c.req.valid('json')
      const agent = await botService.create({
        name: input.name,
        username: input.username,
        description: input.description,
        avatarUrl: input.avatarUrl
          ? (mediaService.normalizeMediaUrl(input.avatarUrl) ?? undefined)
          : (input.avatarUrl ?? undefined),
        kernelType: input.kernelType,
        config: input.config,
        botMode: input.botMode,
        allowedServerIds: input.allowedServerIds,
        ownerId: user.userId,
      })
      return c.json(resolveBotIdentityMedia(mediaService, agent), 201)
    } catch (err) {
      return failure(c, err)
    }
  })

  botHandler.get('/:id/chat-access', async (c) => {
    const actor = sessionActor(c.get('actor'))
    const id = botIdOrNotFound(c)
    const bot = id ? await container.resolve('agentDao').findById(id) : null
    if (!bot) return c.json({ ok: false, error: 'Bot not found' }, 404)
    return c.json(await container.resolve('rentalService').botChatAccess(bot, actor.userId))
  })

  botHandler.get('/:id', async (c) => {
    const user = c.get('user')
    const id = botIdOrNotFound(c)
    if (!id) return c.json({ ok: false, error: 'Bot not found' }, 404)
    const agent = await container.resolve('botService').getById(id)
    if (!agent) return c.json({ ok: false, error: 'Bot not found' }, 404)
    if (agent.ownerId !== user.userId) return c.json({ ok: false, error: 'Forbidden' }, 403)
    const mediaService = container.resolve('mediaService')
    if (c.get('firstPartyBusiness')) return c.json(resolveBotIdentityMedia(mediaService, agent))
    const placement = (await placements(container, user.userId))?.get(id) ?? null
    return c.json({ ...resolveBotIdentityMedia(mediaService, agent), placement })
  })

  botHandler.patch('/:id', zValidator('json', updateBotSchema), async (c) => {
    const botService = container.resolve('botService')
    const mediaService = container.resolve('mediaService')
    const user = c.get('user')
    const id = botIdOrNotFound(c)
    if (!id) return c.json({ ok: false, error: 'Bot not found' }, 404)
    const input = c.req.valid('json')

    const agent = await botService.update(id, user.userId, {
      ...input,
      ...(input.avatarUrl !== undefined
        ? {
            avatarUrl:
              input.avatarUrl === null
                ? null
                : (mediaService.normalizeMediaUrl(input.avatarUrl) ?? undefined),
          }
        : {}),
    })
    if (!agent) {
      return c.json({ ok: false, error: 'Bot not found' }, 404)
    }
    return c.json(resolveBotIdentityMedia(mediaService, agent))
  })

  botHandler.get('/:id/token', requireDevice, async (c) => {
    const id = botIdOrNotFound(c)
    if (!id) return c.json({ code: 'BOT_NOT_FOUND' }, 404)
    c.header('Cache-Control', 'private, no-store')
    const state = await container.resolve('botService').credentialStatus(id, c.get('user').userId)
    return c.json(state)
  })

  botHandler.post('/:id/token', requireDevice, async (c) => {
    const id = botIdOrNotFound(c)
    if (!id) return c.json({ code: 'BOT_NOT_FOUND' }, 404)
    c.header('Cache-Control', 'private, no-store')
    const { token, expiresAt } = await container
      .resolve('botService')
      .generateToken(id, c.get('user').userId)
    return c.json({ token, expiresAt })
  })

  botHandler.delete('/:id/token', requireDevice, async (c) => {
    const id = botIdOrNotFound(c)
    if (!id) return c.json({ code: 'BOT_NOT_FOUND' }, 404)
    await container.resolve('botService').revokeToken(id, c.get('user').userId)
    return c.json({ ok: true })
  })

  botHandler.delete('/:id', async (c) => {
    const botService = container.resolve('botService')
    const user = c.get('user')
    const id = botIdOrNotFound(c)
    if (!id) return c.json({ ok: false, error: 'Bot not found' }, 404)

    await botService.delete(id, user.userId)
    return c.json({ ok: true })
  })

  botHandler.post('/:id/heartbeat', async (c) => {
    const botService = container.resolve('botService')
    const user = c.get('user')
    const id = botIdOrNotFound(c)
    if (!id) return c.json({ ok: false, error: 'Bot not found' }, 404)
    try {
      const agent = await botService.heartbeat(id, user.userId)
      return c.json({ ok: true, status: agent?.status, lastHeartbeat: agent?.lastHeartbeat })
    } catch (err) {
      return failure(c, err)
    }
  })

  botHandler.post('/:id/usage-snapshot', zValidator('json', usageSnapshotSchema), async (c) => {
    const id = botIdOrNotFound(c)
    if (!id) return c.json({ ok: false, error: 'Bot not found' }, 404)
    const actor = c.get('actor')
    if (actor.kind !== 'bot' || actor.botId !== id.toLowerCase())
      return c.json({ ok: false, error: 'Bot credential required' }, 403)
    try {
      await container.resolve('cloudUsageService').recordBotSnapshot(actor, c.req.valid('json'))
      return c.json({ ok: true })
    } catch (err) {
      return failure(c, err)
    }
  })

  botHandler.get('/:id/config', async (c) => {
    const botService = container.resolve('botService')
    const user = c.get('user')
    const id = botIdOrNotFound(c)
    if (!id) return c.json({ error: 'Bot not found' }, 404)
    const agent = await botService.getById(id)
    if (!agent) return c.json({ error: 'Bot not found' }, 404)
    // Allow both the owner and the Bot account
    if (agent.ownerId !== user.userId && agent.userId !== user.userId) {
      return c.json({ error: 'Forbidden' }, 403)
    }
    const botPolicyService = container.resolve('botPolicyService')
    try {
      const config = await botPolicyService.getRemoteConfig(id)
      return c.json(config)
    } catch (err) {
      return failure(c, err)
    }
  })

  botHandler.get('/:id/slash-commands', async (c) => {
    const botService = container.resolve('botService')
    const user = c.get('user')
    const id = botIdOrNotFound(c)
    if (!id) return c.json({ ok: false, error: 'Bot not found' }, 404)
    try {
      const commands = await botService.getSlashCommands(id, user.userId)
      return c.json({ commands })
    } catch (err) {
      return failure(c, err)
    }
  })

  // PUT /api/bots/:id/slash-commands — called by running Bot after pack discovery
  botHandler.put('/:id/slash-commands', async (c) => {
    const botService = container.resolve('botService')
    const user = c.get('user')
    const id = botIdOrNotFound(c)
    if (!id) return c.json({ ok: false, error: 'Bot not found' }, 404)
    try {
      const body = await c.req.json<{ commands?: unknown }>()
      const commands = await botService.updateSlashCommands(id, user.userId, body.commands)
      try {
        const agent = await botService.getById(id)
        if (agent) {
          const channelMemberDao = container.resolve('channelMemberDao')
          const io = container.resolve('io')
          const channelIds = await channelMemberDao.getAllChannelIds(agent.userId)
          for (const channelId of channelIds) {
            io.to(`channel:${channelId}`).emit('channel:slash-commands-updated', {
              channelId,
              botId: id,
              botUserId: agent.userId,
              commandCount: commands.length,
            })
          }
        }
      } catch {
        /* non-critical realtime refresh failure */
      }
      return c.json({ ok: true, commands })
    } catch (err) {
      return failure(c, err)
    }
  })

  const policyResource = z.object({ id: z.string().uuid().toLowerCase() })
  botHandler.get(
    '/:id/policies',
    zValidator('param', policyResource),
    zValidator('query', z.object({ serverId: z.string().uuid().optional() }).strict()),
    async (c) => {
      return c.json(
        await container
          .resolve('botPolicyService')
          .getPolicies(c.get('actor'), c.req.valid('param').id, c.req.valid('query').serverId),
      )
    },
  )

  botHandler.get(
    '/:id/policies/effective/:channelId',
    zValidator('param', policyResource.extend({ channelId: z.string().uuid().toLowerCase() })),
    async (c) => {
      const { id, channelId } = c.req.valid('param')
      return c.json(
        await container.resolve('botPolicyService').getEffective(c.get('actor'), id, channelId),
      )
    },
  )

  botHandler.patch(
    '/:id/policies',
    zValidator('param', policyResource),
    zValidator('json', patches),
    async (c) => {
      return c.json(
        await container
          .resolve('botPolicyService')
          .updatePolicies(c.get('actor'), c.req.valid('param').id, c.req.valid('json').policies),
      )
    },
  )

  botHandler.delete(
    '/:id/policies/:policyId',
    zValidator('param', policyResource.extend({ policyId: z.string().uuid() })),
    async (c) => {
      const { id, policyId } = c.req.valid('param')
      await container.resolve('botPolicyService').deletePolicy(c.get('actor'), id, policyId)
      return c.json({ ok: true })
    },
  )

  botHandler.get('/:id/dashboard', async (c) => {
    const id = botIdOrNotFound(c)
    if (!id) return c.json({ ok: false, error: 'Bot not found' }, 404)
    try {
      return c.json(
        await container.resolve('botDashboardService').getDashboard(id, c.get('user').userId),
      )
    } catch (err) {
      return failure(c, err)
    }
  })

  return botHandler
}
