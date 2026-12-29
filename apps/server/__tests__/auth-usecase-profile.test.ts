import { describe, expect, it, vi } from 'vitest'
import { BotService } from '../src/modules/agents/services/bot.service'
import { AuthUseCase } from '../src/modules/identity/usecases/auth.usecase'

vi.mock('../src/infrastructure/redis', () => ({
  getRedisClient: vi.fn().mockResolvedValue(null),
  presenceKeys: {
    onlineSockets: (userId: string) => `presence:${userId}`,
  },
}))

function createUseCase() {
  const users = new Map([
    [
      'owner-1',
      {
        id: 'owner-1',
        username: 'owner',
        displayName: 'Owner',
        avatarUrl: null,
        isBot: false,
        status: 'offline',
        createdAt: new Date('2026-01-01T00:00:00Z'),
      },
    ],
    [
      'viewer-1',
      {
        id: 'viewer-1',
        username: 'viewer',
        displayName: 'Viewer',
        avatarUrl: null,
        isBot: false,
        status: 'offline',
        createdAt: new Date('2026-01-01T00:00:00Z'),
      },
    ],
    [
      'bot-private',
      {
        id: 'bot-private',
        username: 'private-bot',
        displayName: 'Private Bot',
        avatarUrl: null,
        isBot: true,
        status: 'offline',
        createdAt: new Date('2026-01-01T00:00:00Z'),
      },
    ],
    [
      'bot-shareable',
      {
        id: 'bot-shareable',
        username: 'shareable-bot',
        displayName: 'Shareable Bot',
        avatarUrl: null,
        isBot: true,
        status: 'offline',
        createdAt: new Date('2026-01-01T00:00:00Z'),
      },
    ],
  ])
  const agents = [
    {
      id: 'agent-private',
      userId: 'bot-private',
      ownerId: 'owner-1',
      status: 'running',
      totalOnlineSeconds: 10,
      config: { botMode: 'private', description: 'private' },
    },
    {
      id: 'agent-shareable',
      userId: 'bot-shareable',
      ownerId: 'owner-1',
      status: 'running',
      totalOnlineSeconds: 20,
      config: { botMode: 'shareable', description: 'shareable' },
    },
  ]

  const userDao = {
    findById: vi.fn(async (id: string) => users.get(id) ?? null),
    contactProfiles: vi.fn(async (ids: string[]) => [...new Set(ids)].map((id) => users.get(id))),
  }
  const agentDao = {
    findByUserId: vi.fn(async (id: string) => agents.find((agent) => agent.userId === id) ?? null),
    findByOwnerId: vi.fn(async (id: string) => agents.filter((agent) => agent.ownerId === id)),
  }
  const useCase = new AuthUseCase({
    accessService: {},
    userDao,
    agentDao,
    botService: new BotService({ agentDao, userDao } as never),
    serverDao: {},
    mediaService: {
      resolveAvatarUrl: (value: string | null) => value,
      resolveMediaUrl: (value: string | null) => value,
    },
    walletService: {},
    taskCenterService: {},
  } as never)

  return { useCase, userDao }
}

describe('AuthUseCase public profile Bot privacy', () => {
  it('does not expose a private Bot profile to non-owners', async () => {
    const { useCase } = createUseCase()

    const profile = await useCase.getUserPublicProfile(
      { kind: 'user', userId: 'viewer-1', authMethod: 'jwt', scopes: [] },
      'bot-private',
    )

    expect(profile).toBeNull()
  })

  it('filters private Bots from another user public profile', async () => {
    const { useCase } = createUseCase()

    const profile = await useCase.getUserPublicProfile(
      { kind: 'user', userId: 'viewer-1', authMethod: 'jwt', scopes: [] },
      'owner-1',
    )

    expect(profile?.ownedBots.map((agent) => agent.userId)).toEqual(['bot-shareable'])
  })

  it('keeps private Bots visible to the owner', async () => {
    const { useCase, userDao } = createUseCase()

    const profile = await useCase.getUserPublicProfile(
      { kind: 'user', userId: 'owner-1', authMethod: 'jwt', scopes: [] },
      'owner-1',
    )

    expect(userDao.contactProfiles).toHaveBeenCalledOnce()
    expect(userDao.findById).toHaveBeenCalledOnce()
    expect(profile?.ownedBots.map((agent) => agent.userId).sort()).toEqual([
      'bot-private',
      'bot-shareable',
    ])
  })
})
