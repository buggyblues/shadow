import type { Logger } from 'pino'
import type { AgentDao } from '../data/agent.dao'
import type { AgentPolicyDao } from '../data/agent-policy.dao'
import type { ChannelDao } from '../../messaging/data/channel.dao'
import type { ChannelMemberDao } from '../../messaging/data/channel-member.dao'
import type { RentalContractDao } from '../data/rental-contract.dao'
import type { ServerDao } from '../../community/data/server.dao'
import { resolveAvatarUrl } from '../../../lib/avatar-url'
import { apiError } from '../../../lib/api-error'
import { type Actor, actorHasScope, actorUserId } from '../../../security/actor'
import type { PolicyService } from '../../identity/services/policy.service'
import { editsText, type PolicyPatch } from '../validation/policy'
import type { PolicyRecord } from '../data/agent-policy.dao'
import type { Server as SocketIOServer } from 'socket.io'
import { normalizeSlashCommands } from './bot.service'
import { getBotAllowedServerIds, getBotMode } from './bot-access'
import type { MediaService } from '../../storage/services/media.service'

type Overrides = Partial<
  Pick<PolicyRecord, 'listen' | 'reply' | 'mentionOnly' | 'config' | 'voice'>
>

export function effectivePolicy(base?: Overrides, channel?: Overrides) {
  return {
    listen: channel?.listen ?? base?.listen ?? true,
    reply: channel?.reply ?? base?.reply ?? true,
    mentionOnly: channel?.mentionOnly ?? base?.mentionOnly ?? true,
    config: { replyToBots: false, ...base?.config, ...channel?.config },
    voice: {
      listen: true,
      autoJoin: false,
      consumeAudio: true,
      consumeScreenShare: true,
      screenshotIntervalSeconds: null,
      ...base?.voice,
      ...channel?.voice,
    },
  }
}

function publicPolicy(row: PolicyRecord, text = true) {
  const { id, serverId, channelId, voice, listen, reply, mentionOnly, config } = row
  return { id, serverId, channelId, voice, ...(text ? { listen, reply, mentionOnly, config } : {}) }
}

export class BotPolicyService {
  constructor(
    private deps: {
      agentPolicyDao: AgentPolicyDao
      policyService: PolicyService
      io?: Pick<SocketIOServer, 'to'>
      agentDao: AgentDao
      serverDao: ServerDao
      channelDao: ChannelDao
      channelMemberDao: ChannelMemberDao
      rentalContractDao: RentalContractDao
      mediaService?: Pick<MediaService, 'resolveMediaUrl'> &
        Partial<Pick<MediaService, 'resolveAvatarUrl'>>
      logger: Logger
    },
  ) {}

  private async agent(agentId: string) {
    const row = await this.deps.agentDao.findById(agentId)
    if (!row) throw apiError('BOT_NOT_FOUND', 404)
    return row
  }

  async getPolicies(actor: Actor, agentId: string, serverId?: string) {
    if ((await this.agent(agentId)).ownerId !== actorUserId(actor))
      throw apiError('BOT_OWNER_REQUIRED', 403)
    return (await this.deps.agentPolicyDao.findByAgentId(agentId, serverId)).map((row) =>
      publicPolicy(row),
    )
  }

  private async channel(actor: Actor, channelId: string, botUserId: string) {
    const { channel } = await this.deps.policyService.requireChannelRead(actor, channelId)
    if (channel.kind !== 'server' || !channel.serverId || channel.isArchived)
      throw apiError('BOT_POLICY_CHANNEL_INVALID', 400)
    if (!(await this.deps.channelMemberDao.get(channelId, botUserId)))
      throw apiError('BOT_CHANNEL_MEMBERSHIP_REQUIRED', 403)
    return channel.serverId
  }

  async getEffective(actor: Actor, agentId: string, channelId: string) {
    const agent = await this.agent(agentId)
    const serverId = await this.channel(actor, channelId, agent.userId)
    const rows = await this.deps.agentPolicyDao.findByAgentId(agentId, serverId)
    const local = rows.find((row) => row.channelId === channelId)
    const policy = effectivePolicy(
      rows.find((row) => row.channelId === null),
      local,
    )
    const userId = actorUserId(actor)
    const canReadText =
      agent.ownerId === userId ||
      !!(await this.deps.rentalContractDao.findActiveByTenantAndAgentId(userId, agentId))
    return {
      serverId,
      channelId,
      ...(canReadText ? { id: local?.id, ...policy } : { voice: policy.voice }),
    }
  }

  private async manageVoice(actor: Actor, channelId: string) {
    if (actor.kind === 'pat' && !actorHasScope(actor, 'channels:write'))
      throw apiError('INSUFFICIENT_PAT_SCOPE', 403)
    await this.deps.policyService.requireChannelManage(actor, channelId)
  }

  private notify(userId: string, row: PolicyRecord) {
    const { agentId, serverId, channelId } = row
    try {
      this.deps.io
        ?.to('user:' + userId)
        .emit('bot:policy-changed', { botId: agentId, serverId, channelId })
      if (channelId && Object.keys(row.voice).length)
        this.deps.io
          ?.to('channel:' + channelId)
          .emit('voice:policy-updated', { botId: agentId, channelId })
    } catch (err) {
      this.deps.logger.warn({ err }, 'Bot policy refresh failed')
    }
  }

  async updatePolicies(actor: Actor, agentId: string, inputs: PolicyPatch[]) {
    const agent = await this.agent(agentId)
    const userId = actorUserId(actor)
    const owner = agent.ownerId === userId
    const text = inputs.some(editsText)
    if (!owner && text && inputs.some((p) => !p.channelId))
      throw apiError('BOT_OWNER_REQUIRED', 403)
    const checked = new Set<string>()
    for (const input of inputs) {
      if (!checked.has(input.serverId)) {
        await this.deps.policyService.requireServerMember(actor, input.serverId)
        if (!(await this.deps.serverDao.getMember(input.serverId, agent.userId)))
          throw apiError('BOT_SPACE_MEMBERSHIP_REQUIRED', 403)
        checked.add(input.serverId)
      }
      if (input.channelId) {
        if ((await this.channel(actor, input.channelId, agent.userId)) !== input.serverId)
          throw apiError('BOT_POLICY_CHANNEL_INVALID', 400)
        if (input.voice) await this.manageVoice(actor, input.channelId)
      }
    }
    const rows = await this.deps.agentDao.edit(agentId, async (tx, current) => {
      if (current.ownerId !== agent.ownerId || current.userId !== agent.userId)
        throw apiError('BOT_CHANGED', 409)
      if (
        text &&
        !owner &&
        !(await this.deps.rentalContractDao.findActiveByTenantAndAgentId(userId, agentId, tx))
      )
        throw apiError('BOT_ACCESS_DENIED', 403)
      return this.deps.agentPolicyDao.patch(tx, agentId, inputs)
    })
    for (const row of rows) this.notify(agent.userId, row)
    return rows.map((row) => publicPolicy(row, owner || text))
  }

  async deletePolicy(actor: Actor, agentId: string, policyId: string) {
    const agent = await this.agent(agentId)
    if (agent.ownerId !== actorUserId(actor)) throw apiError('BOT_OWNER_REQUIRED', 403)
    const policy = await this.deps.agentPolicyDao.findById(agentId, policyId)
    if (!policy) throw apiError('POLICY_NOT_FOUND', 404)
    const voice = Object.keys(policy.voice).length > 0
    if (voice && policy.channelId) await this.manageVoice(actor, policy.channelId)
    const deleted = await this.deps.agentDao.edit(agentId, async (tx, current) => {
      if (current.ownerId !== agent.ownerId) throw apiError('BOT_OWNER_REQUIRED', 403)
      return this.deps.agentPolicyDao.remove(tx, agentId, policyId, voice)
    })
    if (!deleted) throw apiError('POLICY_CHANGED', 409)
    this.notify(agent.userId, deleted)
  }

  /**
   * Get the full remote config for an agent (what the plugin fetches on startup).
   *
   * Returns the list of servers the bot user has joined, with channels and
   * per-channel policies. If no channel-specific policy exists, the server-wide
   * default is used. If no server-wide default exists, conservative IM defaults
   * are returned (listen: true, reply: true, mentionOnly: true).
   */
  async getRemoteConfig(agentId: string) {
    const agent = await this.deps.agentDao.findById(agentId)
    if (!agent) {
      throw Object.assign(new Error('Bot not found'), { status: 404 })
    }

    // Find all servers the bot user has joined
    const memberships = await this.deps.serverDao.findByUserId(agent.userId)
    const botMode = getBotMode(agent.config)
    const allowedServerIds = getBotAllowedServerIds(agent.config)
    const activeContracts = await this.deps.rentalContractDao.findActiveByAgentId(agentId)
    const activeTenantIds = Array.from(
      new Set(activeContracts.map((contract) => contract.tenantId)),
    )
    const allowedTriggerUserIds = [agent.ownerId, ...activeTenantIds]

    // Get all policies for the agent
    const allPolicies = await this.deps.agentPolicyDao.findByAgentId(agentId)

    const canUseInServer = async (serverId: string) => {
      if (botMode === 'private') {
        return allowedServerIds.includes(serverId)
      }
      const ownerMember = await this.deps.serverDao.getMember(serverId, agent.ownerId)
      if (ownerMember) return true
      for (const tenantId of activeTenantIds) {
        const tenantMember = await this.deps.serverDao.getMember(serverId, tenantId)
        if (tenantMember) return true
      }
      return false
    }

    const visibleMemberships = []
    for (const membership of memberships) {
      if (await canUseInServer(membership.server.id)) {
        visibleMemberships.push(membership)
      }
    }

    const buildRuntimePolicy = (base?: PolicyRecord, channel?: PolicyRecord) => {
      const policy = effectivePolicy(base, channel)
      return {
        ...policy,
        config: {
          ...policy.config,
          allowedTriggerUserIds,
          ownerId: agent.ownerId,
          activeTenantIds,
        },
      }
    }

    // Build the response
    const servers = await Promise.all(
      visibleMemberships.map(async ({ server }) => {
        const channels = await this.deps.channelDao.findByServerId(server.id)
        const channelIds = channels.map((ch) => ch.id)
        // Membership failures must not expand a Bot's channel scope.
        const visibleChannelIds = new Set(
          await this.deps.channelMemberDao.getUserChannelIds(agent.userId, channelIds),
        )
        const joinableChannels = channels.filter((ch) => visibleChannelIds.has(ch.id))
        const serverPolicies = allPolicies.filter((p) => p.serverId === server.id)

        // Find server-wide default policy (channelId is null)
        const serverDefault = serverPolicies.find((p) => p.channelId === null)
        const defaultPolicy = buildRuntimePolicy(serverDefault)

        return {
          id: server.id,
          name: server.name,
          slug: server.slug,
          iconUrl: resolveAvatarUrl(this.deps.mediaService, server.iconUrl),
          defaultPolicy,
          channels: joinableChannels.map((ch) => {
            const channelPolicy = serverPolicies.find((p) => p.channelId === ch.id)
            return {
              id: ch.id,
              name: ch.name,
              type: ch.type,
              kind: ch.kind,
              topic: ch.topic,
              isPrivate: ch.isPrivate,
              routeType: 'channel' as const,
              policy: channelPolicy
                ? buildRuntimePolicy(serverDefault, channelPolicy)
                : defaultPolicy,
            }
          }),
        }
      }),
    )

    return {
      botId: agentId,
      botUserId: agent.userId,
      ownerId: agent.ownerId,
      botMode,
      allowedServerIds,
      activeTenantIds,
      allowedTriggerUserIds,
      slashCommands: normalizeSlashCommands(
        (agent.config as Record<string, unknown>)?.slashCommands,
      ),
      servers,
    }
  }
}
