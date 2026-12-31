import type { ChannelAccessService } from '../../messaging/services/channel-access.service'
import type { ChannelDao } from '../../messaging/data/channel.dao'
import type { ServerDao } from '../../community/data/server.dao'
import { type Actor, type ActorInput, actorHasScope, actorUserId } from '../../../security/actor'

type ServerRole = 'owner' | 'admin' | 'member'

const ROLE_WEIGHT: Record<ServerRole, number> = {
  member: 0,
  admin: 1,
  owner: 2,
}

export class PolicyService {
  constructor(
    private deps: {
      serverDao: ServerDao
      channelDao: ChannelDao
      channelAccessService: ChannelAccessService
    },
  ) {}

  requireCapability(actor: Actor, capability: string) {
    if (!actorHasScope(actor, capability)) {
      throw Object.assign(new Error(`Requires capability: ${capability}`), { status: 403 })
    }
  }

  async requireServerMember(actor: ActorInput, serverId: string) {
    const userId = actorUserId(actor)
    const member = await this.deps.serverDao.getMember(serverId, userId)
    if (!member) {
      throw Object.assign(new Error('Not a member of this server'), { status: 403 })
    }
    return member
  }

  async requireServerRole(actor: ActorInput, serverId: string, minRole: ServerRole) {
    const member = await this.requireServerMember(actor, serverId)
    if ((ROLE_WEIGHT[member.role] ?? 0) < ROLE_WEIGHT[minRole]) {
      throw Object.assign(new Error(`Requires ${minRole} role or higher`), { status: 403 })
    }
    return member
  }

  async requireServerOwner(actor: ActorInput, serverId: string) {
    return this.requireServerRole(actor, serverId, 'owner')
  }

  async requireChannelRead(actor: ActorInput, channelId: string) {
    const access = await this.deps.channelAccessService.lookup(channelId, actorUserId(actor))
    if (!access.ok || !access.channel)
      throw Object.assign(new Error(access.error ?? 'Channel access denied'), {
        status: access.status ?? 403,
      })
    return {
      channel: access.channel,
      serverMember: access.serverMember ?? null,
      channelMember: access.channelMember ?? null,
    }
  }

  async requireChannelManage(actor: ActorInput, channelId: string) {
    const channel = await this.deps.channelDao.findById(channelId)
    if (!channel) throw Object.assign(new Error('Channel not found'), { status: 404 })
    if (channel.kind !== 'server' || !channel.serverId) {
      throw Object.assign(new Error('Direct channels cannot be managed through server policy'), {
        status: 403,
      })
    }
    await this.requireServerRole(actor, channel.serverId, 'admin')
    return channel
  }

  async accessibleChannelIds(actor: ActorInput, serverId?: string): Promise<string[]> {
    if (serverId) await this.requireServerMember(actor, serverId)
    return this.deps.channelDao.visibleChannelIds(actorUserId(actor), serverId)
  }
}
