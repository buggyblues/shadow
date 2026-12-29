import { describe, expect, it, vi } from 'vitest'
import type { AppContainer } from '../src/bootstrap/services'
import { createChannelHandler } from '../src/modules/messaging/routes/channel.handler'
import { Hono } from 'hono'

function createMockContainer(registry: Record<string, unknown>): AppContainer {
  return {
    resolve: vi.fn((key: string) => {
      const dependency = registry[key]
      if (!dependency) throw new Error(`Missing mock dependency: ${key}`)
      return dependency
    }),
  } as unknown as AppContainer
}

function authHeaders(userId = 'user-1') {
  return { 'x-test-actor': userId }
}
function testChannel(container: AppContainer) {
  const app = new Hono()
  app.use('*', async (c, next) => {
    const userId = c.req.header('x-test-actor')
    if (userId) c.set('user', { userId, username: userId, tokenKind: 'jwt' })
    await next()
  })
  return app.route('/', createChannelHandler(container))
}

describe('channel slash command registry', () => {
  it('loads the IM channel and app summaries without a separate inbox lookup', async () => {
    const accessChannel = {
      id: 'channel-1',
      kind: 'server',
      serverId: 'server-1',
      isPrivate: false,
    }
    const appSummaries = [
      {
        id: 'space-app-1',
        serverId: 'server-1',
        appKey: 'demo-app',
        name: 'Demo App',
        iconUrl: null,
        status: 'installed',
      },
    ]
    const channelAccessService = {
      getAccess: vi.fn().mockResolvedValue({
        channel: accessChannel,
        serverMember: { serverId: 'server-1', userId: 'user-1', role: 'member' },
        channelMember: { userId: 'user-1' },
        canManage: false,
        canAccess: true,
      }),
    }
    const channelService = {
      getById: vi.fn().mockResolvedValue(accessChannel),
      getByServerIdForUser: vi.fn().mockResolvedValue([accessChannel]),
      getChannelMembers: vi.fn().mockResolvedValue([]),
    }
    const serverService = {
      getById: vi.fn().mockResolvedValue({
        id: 'server-1',
        name: 'Shadow',
        slug: 'shadow',
        iconUrl: 'media://server-icon',
        bannerUrl: null,
      }),
      getMembers: vi.fn().mockResolvedValue([]),
    }
    const messageService = {
      getByChannelId: vi.fn().mockResolvedValue({ messages: [], hasMore: false }),
    }
    const spaceAppService = {
      listSummaries: vi.fn().mockResolvedValue(appSummaries),
    }
    const mediaService = {
      resolveMediaUrl: vi.fn((url: string | null | undefined) => url),
    }
    const agentDao = {
      findByUserIds: vi.fn(),
    }

    const app = testChannel(
      createMockContainer({
        channelAccessService,
        channelJoinRequestDao: {},
        channelService,
        serverService,
        messageService,
        spaceAppService,
        mediaService,
        agentDao,
      }),
    )

    const res = await app.request('/channels/channel-1/bootstrap?messagesLimit=50', {
      headers: authHeaders(),
    })
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).not.toHaveProperty('botInboxes')
    expect(body.channels).toEqual([accessChannel])
    expect(body.appSummaries).toEqual(appSummaries)
    expect(spaceAppService.listSummaries).toHaveBeenCalledWith(
      'server-1',
      expect.objectContaining({
        kind: 'user',
        userId: 'user-1',
      }),
      {
        serverMember: expect.objectContaining({ serverId: 'server-1', userId: 'user-1' }),
      },
    )
  })

  it('returns registered Bot slash commands in direct messages', async () => {
    const channelService = {
      getById: vi.fn().mockResolvedValue({ id: 'dm-1', kind: 'dm', serverId: null }),
      getDirectChannelById: vi.fn().mockResolvedValue({ id: 'dm-1', kind: 'dm' }),
      findDirectPeer: vi.fn().mockResolvedValue({
        id: 'bot-user-1',
        username: 'audit-bot',
        displayName: 'Audit Bot',
        isBot: true,
      }),
    }
    const agentDao = {
      findByUserIds: vi.fn().mockResolvedValue([
        {
          id: 'agent-1',
          userId: 'bot-user-1',
          config: {
            slashCommands: [
              { name: '/audit', description: ' Run audit ', aliases: ['/a'] },
              { name: 'bad name!' },
            ],
          },
        },
      ]),
    }

    const app = testChannel(
      createMockContainer({
        channelService,
        serverDao: {},
        channelMemberDao: {},
        agentDao,
      }),
    )

    const res = await app.request('/channels/dm-1/slash-commands', {
      headers: authHeaders(),
    })
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(channelService.getDirectChannelById).toHaveBeenCalledWith('dm-1', 'user-1')
    expect(agentDao.findByUserIds).toHaveBeenCalledWith(['bot-user-1'])
    expect(body).toEqual({
      commands: [
        {
          name: 'audit',
          description: 'Run audit',
          aliases: ['a'],
          botId: 'agent-1',
          botUserId: 'bot-user-1',
          botUsername: 'audit-bot',
          botDisplayName: 'Audit Bot',
        },
      ],
    })
  })

  it('does not expose direct message slash commands to non-participants', async () => {
    const channelService = {
      getById: vi.fn().mockResolvedValue({ id: 'dm-1', kind: 'dm', serverId: null }),
      getDirectChannelById: vi
        .fn()
        .mockRejectedValue(
          Object.assign(new Error('Not a participant of this direct channel'), { status: 403 }),
        ),
      findDirectPeer: vi.fn(),
    }
    const agentDao = {
      findByUserIds: vi.fn(),
    }

    const app = testChannel(
      createMockContainer({
        channelService,
        serverDao: {},
        channelMemberDao: {},
        agentDao,
      }),
    )

    const res = await app.request('/channels/dm-1/slash-commands', {
      headers: authHeaders('other-user'),
    })

    expect(res.status).toBe(403)
    expect(channelService.findDirectPeer).not.toHaveBeenCalled()
    expect(agentDao.findByUserIds).not.toHaveBeenCalled()
  })
})
