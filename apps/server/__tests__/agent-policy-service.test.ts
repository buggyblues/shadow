import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  BotPolicyService,
  effectivePolicy,
} from '../src/modules/agents/services/bot-policy.service'

describe('agent policy remote config', () => {
  const agentId = 'agent-1'
  const agentUserId = 'bot-user-1'
  const ownerId = 'owner-1'
  const serverId = 'server-1'

  const deps = {
    agentDao: {
      findById: vi.fn(),
    },
    agentPolicyDao: {
      findByAgentId: vi.fn(),
    },
    serverDao: {
      findByUserId: vi.fn(),
      getMember: vi.fn(),
    },
    channelDao: {
      findByServerId: vi.fn(),
    },
    channelMemberDao: {
      getUserChannelIds: vi.fn(),
    },
    rentalContractDao: {
      findActiveByAgentId: vi.fn(),
    },
    logger: {
      warn: vi.fn(),
    },
  }

  let service: BotPolicyService

  beforeEach(() => {
    vi.clearAllMocks()
    service = new BotPolicyService(
      deps as unknown as ConstructorParameters<typeof BotPolicyService>[0],
    )
    deps.agentDao.findById.mockResolvedValue({
      id: agentId,
      userId: agentUserId,
      ownerId,
      config: { botMode: 'shareable' },
    })
    deps.agentPolicyDao.findByAgentId.mockResolvedValue([])
    deps.serverDao.findByUserId.mockResolvedValue([
      { server: { id: serverId, name: 'Project', slug: 'project', iconUrl: null } },
    ])
    deps.serverDao.getMember.mockResolvedValue({ userId: ownerId, serverId })
    deps.channelDao.findByServerId.mockResolvedValue([
      {
        id: 'private-1',
        name: 'Private',
        type: 'text',
        kind: 'server',
        serverId,
        topic: 'Private conversation',
        isPrivate: true,
      },
      {
        id: 'channel-1',
        name: 'general',
        type: 'text',
        kind: 'server',
        serverId,
        topic: 'General discussion',
        isPrivate: false,
      },
    ])
    deps.channelMemberDao.getUserChannelIds.mockResolvedValue(['private-1', 'channel-1'])
    deps.rentalContractDao.findActiveByAgentId.mockResolvedValue([])
  })

  it('inherits unset fields while retaining explicit false and server-derived access', () => {
    const base = {
      reply: false,
      listen: true,
      mentionOnly: false,
      config: { keywords: ['notice'], replyToBots: true },
    }
    const scope = {
      reply: null,
      listen: false,
      mentionOnly: null,
      config: { replyToBots: false },
      voice: { autoJoin: true },
    }
    expect(effectivePolicy(base, scope)).toMatchObject({
      reply: false,
      listen: false,
      mentionOnly: false,
      config: { keywords: ['notice'], replyToBots: false },
      voice: { autoJoin: true },
    })
    expect(effectivePolicy()).toMatchObject({
      mentionOnly: true,
      config: { replyToBots: false },
      voice: { autoJoin: false },
    })
  })

  it('withholds all channel metadata when membership cannot be determined', async () => {
    deps.channelMemberDao.getUserChannelIds.mockRejectedValueOnce(new Error('Unavailable'))
    await expect(service.getRemoteConfig(agentId)).rejects.toThrow('Unavailable')
    deps.channelMemberDao.getUserChannelIds.mockResolvedValueOnce(['channel-1'])
    const response = await service.getRemoteConfig(agentId)
    expect(JSON.stringify(response)).not.toContain('Private conversation')
  })

  it('routes public and private IM through the same channel policy', async () => {
    const config = await service.getRemoteConfig(agentId)
    const channels = config.servers[0]?.channels

    expect(channels).toEqual([
      expect.objectContaining({
        id: 'private-1',
        kind: 'server',
        isPrivate: true,
        routeType: 'channel',
      }),
      expect.objectContaining({
        id: 'channel-1',
        kind: 'server',
        isPrivate: false,
        routeType: 'channel',
      }),
    ])
    expect(JSON.stringify(config)).not.toContain('bot-collaborations/claim')
  })
})
