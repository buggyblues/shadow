import { botAdmissionError } from '../src/modules/agents/services/bot-access'
import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createMediaHandler,
  createSignedMediaHandler,
} from '../src/modules/storage/routes/media.handler'
import { authMiddleware } from '../src/middleware/auth.middleware'
import { MediaService } from '../src/modules/storage/services/media.service'
import { MessageService } from '../src/modules/messaging/message-service'
import { ServerService } from '../src/modules/community/services/server.service'

// Mock DAO helpers
function createMockServerDao(overrides = {}) {
  return {
    join: vi.fn(),
    createWithOwner: vi.fn(),
    findById: vi.fn(),
    findBySlug: vi.fn(),
    findByInviteCode: vi.fn(),
    findByUserId: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateById: vi.fn(),
    delete: vi.fn(),
    addMember: vi.fn(),
    removeMember: vi.fn(),
    getMember: vi.fn(),
    getMembers: vi.fn(),
    findAll: vi.fn(),
    findPublic: vi.fn(),
    ...overrides,
  }
}

function createMockChannelDao(overrides = {}) {
  return {
    create: vi.fn(),
    findByServerId: vi.fn(),
    ...overrides,
  }
}

function createMockMessageDao(overrides = {}) {
  return {
    findById: vi.fn(),
    findByChannelId: vi.fn(),
    findWindowAroundMessage: vi.fn(),
    findByThreadId: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    createThread: vi.fn(),
    findThreadById: vi.fn(),
    findThreadByParentMessageId: vi.fn(),
    findTaskCardReadStatesForMessages: vi.fn().mockResolvedValue([]),
    moveRepliesToThread: vi.fn().mockResolvedValue(0),
    touchThread: vi.fn(),
    addReaction: vi.fn(),
    removeReaction: vi.fn(),
    getReactions: vi.fn(),
    getAttachments: vi.fn().mockResolvedValue([]),
    ...overrides,
  }
}

function createMockUserDao(overrides = {}) {
  return {
    findById: vi.fn(),
    updateStatus: vi.fn(),
    ...overrides,
  }
}

function createMockChannelMemberDao(overrides = {}) {
  return {
    addBulk: vi.fn(),
    ...overrides,
  }
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('ServerService', () => {
  describe('getUserServers', () => {
    it('lists only granted Spaces without implicitly joining any configured Space', async () => {
      vi.stubEnv('SHADOWOB_OFFICIAL_OS_SERVER', 'private')
      const serverDao = createMockServerDao({ findByUserId: vi.fn().mockResolvedValue([]) })
      const service = new ServerService({ serverDao } as any)
      expect(await service.getUserServers('user-1')).toEqual([])
      expect(serverDao.join).not.toHaveBeenCalled()
      expect(serverDao.findByUserId).toHaveBeenCalledWith('user-1')
    })
  })

  describe('getByInviteCode', () => {
    it('should return server when invite code is valid', async () => {
      const mockServer = { id: '1', name: 'Test', inviteCode: 'abc12345' }
      const serverDao = createMockServerDao({
        findByInviteCode: vi.fn().mockResolvedValue(mockServer),
      })
      const channelDao = createMockChannelDao()
      const service = new ServerService({
        serverDao: serverDao as any,
        channelDao: channelDao as any,
      })

      const result = await service.getByInviteCode('abc12345')
      expect(result).toEqual(mockServer)
      expect(serverDao.findByInviteCode).toHaveBeenCalledWith('abc12345')
    })

    it('should throw 404 when invite code is invalid', async () => {
      const serverDao = createMockServerDao({
        findByInviteCode: vi.fn().mockResolvedValue(null),
      })
      const channelDao = createMockChannelDao()
      const service = new ServerService({
        serverDao: serverDao as any,
        channelDao: channelDao as any,
      })

      await expect(service.getByInviteCode('invalid1')).rejects.toThrow('Invalid invite code')
    })
  })

  describe('discoverPublic', () => {
    it('should return public servers from DAO', async () => {
      const mockServers = [{ id: '1', name: 'Public Server', memberCount: 10 }]
      const serverDao = createMockServerDao({
        findPublic: vi.fn().mockResolvedValue(mockServers),
      })
      const channelDao = createMockChannelDao()
      const service = new ServerService({
        serverDao: serverDao as any,
        channelDao: channelDao as any,
      })

      const result = await service.discoverPublic(50, 0)
      expect(result).toEqual(mockServers)
      expect(serverDao.findPublic).toHaveBeenCalledWith(50, 0)
    })
  })

  describe('update', () => {
    it('sets wallpaperUpdatedAt when assigning a workspace wallpaper', async () => {
      const mockServer = { id: 'srv1', name: 'Server', slug: null }
      const serverDao = createMockServerDao({
        findById: vi.fn().mockResolvedValue(mockServer),
        update: vi.fn().mockResolvedValue(mockServer),
      })
      const policyService = {
        requireServerRole: vi.fn().mockResolvedValue(undefined),
      }
      const service = new ServerService({
        serverDao: serverDao as any,
        channelDao: createMockChannelDao() as any,
        policyService: policyService as any,
      })

      await service.update(
        'srv1',
        {
          wallpaperType: 'html',
          wallpaperUrl: '/shadow/uploads/wallpaper.html',
          wallpaperWorkspaceFileId: 'file1',
          wallpaperInteractive: true,
        },
        'owner1',
      )

      expect(policyService.requireServerRole).toHaveBeenCalledWith('owner1', 'srv1', 'admin')
      expect(serverDao.update).toHaveBeenCalledWith(
        'srv1',
        expect.objectContaining({
          wallpaperType: 'html',
          wallpaperUrl: '/shadow/uploads/wallpaper.html',
          wallpaperWorkspaceFileId: 'file1',
          wallpaperInteractive: true,
          wallpaperUpdatedAt: expect.any(Date),
        }),
      )
    })

    it('clears all wallpaper fields together', async () => {
      const mockServer = { id: 'srv1', name: 'Server', slug: null }
      const serverDao = createMockServerDao({
        findById: vi.fn().mockResolvedValue(mockServer),
        update: vi.fn().mockResolvedValue(mockServer),
      })
      const service = new ServerService({
        serverDao: serverDao as any,
        channelDao: createMockChannelDao() as any,
        policyService: { requireServerRole: vi.fn().mockResolvedValue(undefined) } as any,
      })

      await service.update(
        'srv1',
        {
          wallpaperType: null,
          wallpaperUrl: null,
          wallpaperWorkspaceFileId: null,
          wallpaperInteractive: false,
        },
        'owner1',
      )

      expect(serverDao.update).toHaveBeenCalledWith(
        'srv1',
        expect.objectContaining({
          wallpaperType: null,
          wallpaperUrl: null,
          wallpaperWorkspaceFileId: null,
          wallpaperInteractive: false,
          wallpaperUpdatedAt: null,
        }),
      )
    })

    it('updates shared desktop layout only after admin policy check', async () => {
      const layout = {
        version: 2 as const,
        items: [
          {
            id: 'builtin:workspace',
            kind: 'builtin-app' as const,
            builtinKey: 'workspace',
            title: 'Workspace',
            x: 24,
            y: 56,
          },
        ],
        widgets: [
          {
            id: 'widget:notice',
            kind: 'sticky-note' as const,
            x: 128,
            y: 168,
            widthCells: 6,
            heightCells: 4,
            content: '## Notice',
          },
        ],
      }
      const mockServer = { id: 'srv1', name: 'Server', slug: null, desktopLayout: layout }
      const serverDao = createMockServerDao({
        findById: vi.fn().mockResolvedValue(mockServer),
        update: vi.fn().mockResolvedValue(mockServer),
      })
      const policyService = { requireServerRole: vi.fn().mockResolvedValue(undefined) }
      const service = new ServerService({
        serverDao: serverDao as any,
        channelDao: createMockChannelDao() as any,
        policyService: policyService as any,
      })

      const result = await service.updateDesktopLayout('srv1', layout, 'owner1')

      expect(policyService.requireServerRole).toHaveBeenCalledWith('owner1', 'srv1', 'admin')
      expect(serverDao.update).toHaveBeenCalledWith('srv1', { desktopLayout: layout })
      expect(result).toEqual(mockServer)
    })
  })

  describe('join', () => {
    it('should add member when invite code is valid and user is not a member', async () => {
      const mockServer = { id: 'srv1', name: 'Server', inviteCode: 'abcd1234' }
      const serverDao = createMockServerDao({
        findByInviteCode: vi.fn().mockResolvedValue(mockServer),
        getMember: vi.fn().mockResolvedValue(null),
        join: vi.fn().mockResolvedValue(mockServer),
      })
      const channelDao = createMockChannelDao()
      const service = new ServerService({
        serverDao: serverDao as any,
        channelDao: channelDao as any,
      })

      const result = await service.join('abcd1234', 'u1', 'srv1')
      expect(result).toEqual(mockServer)
      expect(serverDao.join).toHaveBeenCalledWith('srv1', 'u1', {
        kind: 'invite',
        code: 'abcd1234',
      })
    })

    it('should throw 409 when user is already a member', async () => {
      const mockServer = { id: 'srv1', name: 'Server', inviteCode: 'abcd1234' }
      const serverDao = createMockServerDao({
        findByInviteCode: vi.fn().mockResolvedValue(mockServer),
        join: vi
          .fn()
          .mockRejectedValue(Object.assign(new Error('Already a member'), { status: 409 })),
      })
      const channelDao = createMockChannelDao()
      const service = new ServerService({
        serverDao: serverDao as any,
        channelDao: channelDao as any,
      })

      await expect(service.join('abcd1234', 'u1', 'srv1')).rejects.toThrow('Already a member')
    })
  })

  describe('create', () => {
    it('should create server with description and isPublic', async () => {
      const mockServer = { id: 'srv1', name: 'My Server', description: 'Cool', isPublic: true }
      const serverDao = createMockServerDao({
        createWithOwner: vi.fn().mockResolvedValue(mockServer),
        addMember: vi.fn().mockResolvedValue({}),
      })
      const channelDao = createMockChannelDao({
        create: vi.fn().mockResolvedValue({}),
      })
      const service = new ServerService({
        serverDao: serverDao as any,
        channelDao: channelDao as any,
      })

      const result = await service.create(
        { name: 'My Server', description: 'Cool', isPublic: true },
        'user1',
      )
      expect(result.name).toBe('My Server')
      expect(serverDao.createWithOwner).toHaveBeenCalledWith({
        name: 'My Server',
        ownerId: 'user1',
        iconUrl: undefined,
        bannerUrl: undefined,
        description: 'Cool',
        slug: null,
        isPublic: true,
      })
    })
  })
})

describe('MediaService', () => {
  it('forces active content attachments to download disposition in signed tokens', () => {
    const previousSecret = process.env.JWT_SECRET
    process.env.JWT_SECRET = 'test-media-secret'
    try {
      const service = new MediaService({
        logger: { info: vi.fn(), warn: vi.fn() } as any,
        messageDao: {} as any,
        dmService: {} as any,
        policyService: {} as any,
      })

      const result = service.createSignedUrl({
        contentRef: '/shadow/uploads/page.html',
        contentType: 'text/html',
        disposition: 'inline',
        filename: 'page.html',
      })
      const payload = service.verifySignedToken(result.url.split('/').pop()!)

      expect(payload.disposition).toBe('attachment')
      expect(payload.contentType).toBe('text/html')
      expect(result.url).toMatch(/^\/api\/media\/signed\//)
    } finally {
      if (previousSecret === undefined) delete process.env.JWT_SECRET
      else process.env.JWT_SECRET = previousSecret
    }
  })

  it('authorizes channel attachments through the parent message channel', async () => {
    const previousSecret = process.env.JWT_SECRET
    process.env.JWT_SECRET = 'test-media-secret'
    try {
      const messageDao = {
        findAttachmentById: vi.fn().mockResolvedValue({
          id: 'att-1',
          messageId: 'msg-1',
          filename: 'photo.png',
          url: '/shadow/uploads/photo.png',
          contentType: 'image/png',
          size: 12,
        }),
        findById: vi.fn().mockResolvedValue({ id: 'msg-1', channelId: 'ch-1' }),
      }
      const policyService = { requireChannelRead: vi.fn().mockResolvedValue({}) }
      const service = new MediaService({
        logger: { info: vi.fn(), warn: vi.fn() } as any,
        messageDao: messageDao as any,
        dmService: {} as any,
        policyService: policyService as any,
      })

      const result = await service.resolveAttachmentMediaUrl({
        actor: { kind: 'user', userId: 'u-1', authMethod: 'jwt', scopes: [] },
        attachmentId: 'att-1',
        kind: 'channel',
        disposition: 'inline',
      })
      const payload = service.verifySignedToken(result.url.split('/').pop()!)

      expect(policyService.requireChannelRead).toHaveBeenCalledWith(
        { kind: 'user', userId: 'u-1', authMethod: 'jwt', scopes: [] },
        'ch-1',
      )
      expect(payload.disposition).toBe('inline')
      expect(payload.key).toBe('uploads/photo.png')
    } finally {
      if (previousSecret === undefined) delete process.env.JWT_SECRET
      else process.env.JWT_SECRET = previousSecret
    }
  })
})

describe('MediaHandler', () => {
  it('serves public avatar media without requiring bearer auth', async () => {
    const mediaService = {
      readAvatar: vi.fn().mockResolvedValue({
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('avatar'))
            controller.close()
          },
        }),
        status: 200,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Content-Type': 'image/webp',
          'Cross-Origin-Resource-Policy': 'cross-origin',
        },
      }),
    }
    const container = {
      resolve(name: string) {
        if (name === 'mediaService') return mediaService
        throw new Error(`Unexpected dependency: ${name}`)
      },
    } as any

    const handler = new Hono()
    handler.route('/api', createSignedMediaHandler(container))

    const response = await handler.request('/api/avatars/01115712-6e39-4790-a2dc-6ca50e310465')

    expect(response.status).toBe(200)
    expect(await response.text()).toBe('avatar')
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*')
    expect(mediaService.readAvatar).toHaveBeenCalledWith(
      '01115712-6e39-4790-a2dc-6ca50e310465',
      undefined,
    )
  })

  it('serves signed media without requiring bearer auth while keeping upload protected', async () => {
    const mediaAccessGateway = {
      getSignedObjectResponse: vi.fn().mockResolvedValue({
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('ok'))
            controller.close()
          },
        }),
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      }),
    }
    const container = {
      resolve(name: string) {
        if (name === 'mediaAccessGateway') return mediaAccessGateway
        throw new Error(`Unexpected dependency: ${name}`)
      },
    } as any
    const protectedApi = new Hono()
    protectedApi.use('*', authMiddleware)

    const handler = new Hono()
    handler.route('/api', createSignedMediaHandler(container))
    handler.route('/api', protectedApi)
    handler.route('/api/media', createMediaHandler(container))

    const signed = await handler.request('/api/media/signed/test-token.part')
    expect(signed.status).toBe(200)
    expect(await signed.text()).toBe('ok')
    expect(mediaAccessGateway.getSignedObjectResponse).toHaveBeenCalledWith(
      'test-token.part',
      undefined,
    )

    const upload = await handler.request('/api/media/upload', { method: 'POST' })
    expect(upload.status).toBe(401)
  })
})

describe('MessageService', () => {
  describe('threads', () => {
    it('reuses an existing parent thread instead of creating a duplicate', async () => {
      const parentMessage = {
        id: 'message-1',
        content: 'Task root',
        channelId: 'channel-1',
        authorId: 'user-1',
        threadId: null,
      }
      const existingThread = {
        id: 'thread-1',
        channelId: 'channel-1',
        parentMessageId: 'message-1',
        creatorId: 'user-1',
        name: 'Task root',
        isArchived: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      }
      const messageDao = createMockMessageDao({
        findById: vi.fn().mockResolvedValue(parentMessage),
        findThreadByParentMessageId: vi.fn().mockResolvedValue(existingThread),
        createThread: vi.fn(),
        moveRepliesToThread: vi.fn().mockResolvedValue(0),
      })
      const service = new MessageService({
        messageDao: messageDao as any,
        userDao: createMockUserDao() as any,
      })

      const result = await service.createThread('channel-1', 'user-1', {
        name: 'Task root',
        parentMessageId: 'message-1',
      })

      expect(result).toBe(existingThread)
      expect(messageDao.createThread).not.toHaveBeenCalled()
      expect(messageDao.moveRepliesToThread).toHaveBeenCalledWith('message-1', 'thread-1')
    })

    it('routes replies to thread messages back into the same thread', async () => {
      const replyTarget = {
        id: 'thread-message-1',
        content: 'Thread note',
        channelId: 'channel-1',
        authorId: 'user-1',
        threadId: 'thread-1',
      }
      const thread = {
        id: 'thread-1',
        channelId: 'channel-1',
        parentMessageId: 'root-message-1',
        creatorId: 'user-1',
        name: 'Task thread',
        isArchived: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      }
      const created = {
        id: 'reply-message-1',
        content: 'Reply in the task thread',
        channelId: 'channel-1',
        authorId: 'bot-user-1',
        threadId: 'thread-1',
        replyToId: 'thread-message-1',
        createdAt: new Date(),
        updatedAt: new Date(),
        isEdited: false,
        isPinned: false,
      }
      const messageDao = createMockMessageDao({
        findById: vi.fn().mockResolvedValue(replyTarget),
        findThreadById: vi.fn().mockResolvedValue(thread),
        create: vi.fn().mockResolvedValue(created),
      })
      const service = new MessageService({
        messageDao: messageDao as any,
        userDao: createMockUserDao() as any,
        channelDao: { updateLastMessageAt: vi.fn() } as any,
      })

      const result = await service.send('channel-1', 'bot-user-1', {
        content: 'Reply in the task thread',
        replyToId: 'thread-message-1',
      })

      expect(messageDao.create).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId: 'thread-1',
          replyToId: 'thread-message-1',
        }),
      )
      expect(messageDao.touchThread).toHaveBeenCalledWith('thread-1')
      expect(result.threadId).toBe('thread-1')
    })

    it('ensures a discussion thread for messages mentioning multiple Bots', async () => {
      const parentMessage = {
        id: 'message-1',
        content: '@alpha @beta compare approaches',
        channelId: 'channel-1',
        authorId: 'user-1',
        threadId: null,
        metadata: {
          mentions: [
            {
              kind: 'bot',
              targetId: 'bot-user-1',
              userId: 'bot-user-1',
              token: '@alpha',
              label: '@Alpha',
              isBot: true,
            },
            {
              kind: 'bot',
              targetId: 'bot-user-2',
              userId: 'bot-user-2',
              token: '@beta',
              label: '@Beta',
              isBot: true,
            },
          ],
        },
      }
      const thread = {
        id: 'thread-1',
        channelId: 'channel-1',
        parentMessageId: 'message-1',
        creatorId: 'user-1',
        name: '@alpha @beta compare approaches',
        isArchived: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      }
      const messageDao = createMockMessageDao({
        findById: vi.fn().mockResolvedValue(parentMessage),
        findThreadByParentMessageId: vi.fn().mockResolvedValue(null),
        createThread: vi.fn().mockResolvedValue(thread),
      })
      const service = new MessageService({
        messageDao: messageDao as any,
        userDao: createMockUserDao() as any,
      })

      const result = await service.tryEnsureMultiBotMentionThread(parentMessage, 'user-1', {
        channelKind: 'text',
      })

      expect(result).toBe(thread)
      expect(messageDao.createThread).toHaveBeenCalledWith(
        expect.objectContaining({
          channelId: 'channel-1',
          parentMessageId: 'message-1',
          creatorId: 'user-1',
          name: '@alpha @beta compare approaches',
        }),
      )
      expect(messageDao.moveRepliesToThread).toHaveBeenCalledWith('message-1', 'thread-1')
    })

    it('does not create a discussion thread for a single Bot mention', async () => {
      const parentMessage = {
        id: 'message-1',
        content: '@alpha can you check this?',
        channelId: 'channel-1',
        authorId: 'user-1',
        threadId: null,
        metadata: {
          mentions: [
            {
              kind: 'bot',
              targetId: 'bot-user-1',
              userId: 'bot-user-1',
              token: '@alpha',
              label: '@Alpha',
              isBot: true,
            },
          ],
        },
      }
      const messageDao = createMockMessageDao({
        createThread: vi.fn(),
      })
      const service = new MessageService({
        messageDao: messageDao as any,
        userDao: createMockUserDao() as any,
      })

      const result = await service.tryEnsureMultiBotMentionThread(parentMessage, 'user-1', {
        channelKind: 'text',
      })

      expect(result).toBeNull()
      expect(messageDao.createThread).not.toHaveBeenCalled()
    })
  })

  describe('getById', () => {
    it('should return message when found', async () => {
      const mockMessage = { id: 'msg1', content: 'Hello', channelId: 'ch1' }
      const messageDao = createMockMessageDao({
        findById: vi.fn().mockResolvedValue(mockMessage),
      })
      const userDao = createMockUserDao()
      const service = new MessageService({ messageDao: messageDao as any, userDao: userDao as any })

      const result = await service.getById('msg1')
      expect(result).toEqual(mockMessage)
    })

    it('should return null when message not found', async () => {
      const messageDao = createMockMessageDao({
        findById: vi.fn().mockResolvedValue(null),
      })
      const userDao = createMockUserDao()
      const service = new MessageService({ messageDao: messageDao as any, userDao: userDao as any })

      const result = await service.getById('nonexistent')
      expect(result).toBeNull()
    })
  })

  describe('getByChannelId', () => {
    it('should resolve author avatar urls before returning messages', async () => {
      const messageDao = createMockMessageDao({
        findByChannelId: vi.fn().mockResolvedValue({
          messages: [
            {
              id: 'msg1',
              content: 'Hello',
              channelId: 'ch1',
              author: {
                id: 'u1',
                username: 'testuser',
                displayName: 'Test',
                avatarUrl: '/shadow/uploads/avatar.png',
                isBot: false,
              },
            },
          ],
          hasMore: false,
        }),
      })
      const mediaService = {
        resolveAvatarUrl: vi
          .fn()
          .mockReturnValue('/api/avatars/01115712-6e39-4790-a2dc-6ca50e310465'),
      }
      const service = new MessageService({
        messageDao: messageDao as any,
        userDao: createMockUserDao() as any,
        mediaService: mediaService as any,
      })

      const result = await service.getByChannelId('ch1')

      expect(result.messages[0]?.author?.avatarUrl).toBe(
        '/api/avatars/01115712-6e39-4790-a2dc-6ca50e310465',
      )
      expect(mediaService.resolveAvatarUrl).toHaveBeenCalledWith('/shadow/uploads/avatar.png')
    })
  })

  describe('getWindowAroundMessage', () => {
    it('delegates to the message window query and resolves author avatars', async () => {
      const messageDao = createMockMessageDao({
        findWindowAroundMessage: vi.fn().mockResolvedValue({
          messages: [
            {
              id: 'msg2',
              content: 'Target',
              channelId: 'ch1',
              author: {
                id: 'u1',
                username: 'testuser',
                displayName: 'Test',
                avatarUrl: '/shadow/uploads/avatar.png',
                isBot: false,
              },
            },
          ],
          hasMore: true,
        }),
      })
      const mediaService = {
        resolveAvatarUrl: vi
          .fn()
          .mockReturnValue('/api/avatars/01115712-6e39-4790-a2dc-6ca50e310465'),
      }
      const service = new MessageService({
        messageDao: messageDao as any,
        userDao: createMockUserDao() as any,
        mediaService: mediaService as any,
      })

      const result = await service.getWindowAroundMessage('ch1', 'msg2', 50)

      expect(messageDao.findWindowAroundMessage).toHaveBeenCalledWith('ch1', 'msg2', 50)
      expect(result?.hasMore).toBe(true)
      expect(result?.messages[0]?.author?.avatarUrl).toBe(
        '/api/avatars/01115712-6e39-4790-a2dc-6ca50e310465',
      )
    })
  })

  describe('addReaction', () => {
    it('should add reaction to existing message', async () => {
      const mockMessage = { id: 'msg1', content: 'Hello' }
      const mockReaction = { id: 'r1', messageId: 'msg1', userId: 'u1', emoji: '👍' }
      const messageDao = createMockMessageDao({
        findById: vi.fn().mockResolvedValue(mockMessage),
        addReaction: vi.fn().mockResolvedValue(mockReaction),
      })
      const userDao = createMockUserDao()
      const service = new MessageService({ messageDao: messageDao as any, userDao: userDao as any })

      const result = await service.addReaction('msg1', 'u1', { emoji: '👍' })
      expect(result.emoji).toBe('👍')
    })

    it('should throw 404 for reaction on non-existent message', async () => {
      const messageDao = createMockMessageDao({
        findById: vi.fn().mockResolvedValue(null),
      })
      const userDao = createMockUserDao()
      const service = new MessageService({ messageDao: messageDao as any, userDao: userDao as any })

      await expect(service.addReaction('nonexistent', 'u1', { emoji: '👍' })).rejects.toThrow(
        'Message not found',
      )
    })
  })

  describe('getReactions', () => {
    it('should return reactions for a message', async () => {
      const mockRawReactions = [
        { id: 'r1', messageId: 'msg1', userId: 'u1', emoji: '👍', createdAt: new Date() },
        { id: 'r2', messageId: 'msg1', userId: 'u2', emoji: '👍', createdAt: new Date() },
      ]
      const messageDao = createMockMessageDao({
        getReactions: vi.fn().mockResolvedValue(mockRawReactions),
      })
      const userDao = createMockUserDao()
      const service = new MessageService({ messageDao: messageDao as any, userDao: userDao as any })

      const result = await service.getReactions('msg1')
      expect(result).toEqual([{ emoji: '👍', count: 2, userIds: ['u1', 'u2'] }])
    })
  })

  describe('long content handling', () => {
    it('should send message with content at the new 16KB limit', async () => {
      const longContent = 'A'.repeat(16000)
      const mockMessage = {
        id: 'msg-long',
        content: longContent,
        channelId: 'ch1',
        authorId: 'u1',
        createdAt: new Date(),
        updatedAt: new Date(),
        isEdited: false,
        isPinned: false,
      }
      const messageDao = createMockMessageDao({
        create: vi.fn().mockResolvedValue(mockMessage),
      })
      const userDao = createMockUserDao({
        findById: vi.fn().mockResolvedValue({
          id: 'u1',
          username: 'testuser',
          displayName: 'Test',
          avatarUrl: 'data:image/svg+xml,test-avatar',
          isBot: false,
        }),
      })
      const service = new MessageService({
        messageDao: messageDao as any,
        userDao: userDao as any,
        channelDao: { updateLastMessageAt: vi.fn() } as any,
        agentDao: {} as any,
        agentDashboardDao: {} as any,
      })

      const result = await service.send('ch1', 'u1', { content: longContent })
      expect(result.content).toBe(longContent)
      expect(result.content.length).toBe(16000)
      expect(result.author?.avatarUrl).toBeNull()
      expect(result.author).not.toHaveProperty('avatarName')
    })

    it('should send message with 8KB agent response', async () => {
      const agentContent = 'This is a detailed agent response. '.repeat(200) // ~7200 chars
      const mockMessage = {
        id: 'msg-agent',
        content: agentContent,
        channelId: 'ch1',
        authorId: 'bot-1',
        createdAt: new Date(),
        updatedAt: new Date(),
        isEdited: false,
        isPinned: false,
      }
      const messageDao = createMockMessageDao({
        create: vi.fn().mockResolvedValue(mockMessage),
      })
      const userDao = createMockUserDao({
        findById: vi.fn().mockResolvedValue({
          id: 'bot-1',
          username: 'testbot',
          displayName: 'Test Bot',
          isBot: true,
        }),
      })
      const service = new MessageService({
        messageDao: messageDao as any,
        userDao: userDao as any,
        channelDao: { updateLastMessageAt: vi.fn() } as any,
        agentDao: { findByUserId: vi.fn().mockResolvedValue(null) } as any,
        agentDashboardDao: {
          incrementMessageCount: vi.fn(),
          incrementHourlyMessage: vi.fn(),
          createEvent: vi.fn(),
        } as any,
      })

      const result = await service.send('ch1', 'bot-1', { content: agentContent })
      expect(result.content).toBe(agentContent)
      expect(result.content.length).toBe(agentContent.length)
    })

    it('should auto-link channel attachments into the server workspace', async () => {
      const mockMessage = {
        id: 'msg-with-file',
        content: 'see file',
        channelId: 'ch1',
        authorId: 'u1',
        createdAt: new Date(),
        updatedAt: new Date(),
        isEdited: false,
        isPinned: false,
      }
      const messageDao = createMockMessageDao({
        create: vi.fn().mockResolvedValue(mockMessage),
        createAttachment: vi.fn().mockImplementation((data) =>
          Promise.resolve({
            id: 'att-1',
            ...data,
          }),
        ),
        getAttachments: vi.fn().mockResolvedValue([
          {
            id: 'att-1',
            messageId: 'msg-with-file',
            filename: 'page.html',
            url: '/shadow/uploads/page.html',
            contentType: 'text/html',
            size: 128,
            workspaceNodeId: 'node-1',
          },
        ]),
      })
      const userDao = createMockUserDao({
        findById: vi.fn().mockResolvedValue({ id: 'u1', username: 'testuser', isBot: false }),
      })
      const workspaceService = {
        getOrCreateForServer: vi.fn().mockResolvedValue({ id: 'ws-1', serverId: 'srv-1' }),
        createFile: vi.fn().mockResolvedValue({ id: 'node-1' }),
      }

      const service = new MessageService({
        messageDao: messageDao as any,
        userDao: userDao as any,
        channelDao: {
          findById: vi.fn().mockResolvedValue({ id: 'ch1', serverId: 'srv-1' }),
          updateLastMessageAt: vi.fn(),
        } as any,
        agentDao: {} as any,
        agentDashboardDao: {} as any,
        workspaceService: workspaceService as any,
        logger: { warn: vi.fn() } as any,
      })

      const result = await service.send('ch1', 'u1', {
        content: 'see file',
        attachments: [
          {
            filename: 'page.html',
            url: '/shadow/uploads/page.html',
            contentType: 'text/html',
            size: 128,
          },
        ],
      })

      expect(workspaceService.getOrCreateForServer).toHaveBeenCalledWith('srv-1')
      expect(workspaceService.createFile).toHaveBeenCalledWith(
        'ws-1',
        expect.objectContaining({
          name: 'page.html',
          mime: 'text/html',
          contentRef: '/shadow/uploads/page.html',
          metadata: expect.objectContaining({
            source: 'channel_message_attachment',
            channelId: 'ch1',
            messageId: 'msg-with-file',
            access: { scope: 'server', serverId: 'srv-1' },
          }),
        }),
      )
      expect(messageDao.createAttachment).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceNodeId: 'node-1' }),
      )
      expect(result.attachments[0].workspaceNodeId).toBe('node-1')
    })

    it('should preserve private channel isolation when linking attachments to workspace', async () => {
      const messageDao = createMockMessageDao({
        createAttachment: vi.fn().mockImplementation((data) =>
          Promise.resolve({
            id: 'att-1',
            ...data,
          }),
        ),
      })
      const workspaceService = {
        getOrCreateForServer: vi.fn().mockResolvedValue({ id: 'ws-1', serverId: 'srv-1' }),
        createFile: vi.fn().mockResolvedValue({ id: 'node-1' }),
      }
      const service = new MessageService({
        messageDao: messageDao as any,
        userDao: createMockUserDao() as any,
        channelDao: {
          findById: vi
            .fn()
            .mockResolvedValue({ id: 'private-ch', serverId: 'srv-1', isPrivate: true }),
        } as any,
        agentDao: {} as any,
        agentDashboardDao: {} as any,
        workspaceService: workspaceService as any,
        logger: { warn: vi.fn() } as any,
      })

      await service.createAttachmentForMessage('msg-1', 'private-ch', {
        filename: 'secret.html',
        url: '/shadow/uploads/secret.html',
        contentType: 'text/html',
        size: 128,
      })

      expect(workspaceService.createFile).toHaveBeenCalledWith(
        'ws-1',
        expect.objectContaining({
          metadata: expect.objectContaining({
            access: { scope: 'channel', serverId: 'srv-1', channelId: 'private-ch' },
          }),
        }),
      )
    })

    it('should reject edits to poll messages', async () => {
      const pollMessage = {
        id: 'msg1',
        content: '\u200B',
        channelId: 'ch1',
        authorId: 'u1',
        metadata: {
          cards: [
            {
              id: 'poll-1',
              kind: 'poll',
              pollId: 'poll-1',
              title: 'Pick a time',
            },
          ],
        },
      }
      const messageDao = createMockMessageDao({
        findById: vi.fn().mockResolvedValue(pollMessage),
        updateById: vi.fn(),
      })
      const service = new MessageService({
        messageDao: messageDao as any,
        userDao: createMockUserDao() as any,
        channelDao: {} as any,
        agentDao: {} as any,
        agentDashboardDao: {} as any,
      })

      await expect(service.update('msg1', 'u1', { content: 'edited' })).rejects.toMatchObject({
        status: 400,
      })
      expect(messageDao.updateById).not.toHaveBeenCalled()
    })

    it('should update message with long content', async () => {
      const longContent = 'B'.repeat(12000)
      const existingMessage = {
        id: 'msg1',
        content: 'short',
        channelId: 'ch1',
        authorId: 'u1',
      }
      const updatedMessage = { ...existingMessage, content: longContent, isEdited: true }
      const messageDao = createMockMessageDao({
        findById: vi.fn().mockResolvedValue(existingMessage),
        updateById: vi.fn().mockResolvedValue(updatedMessage),
      })
      const userDao = createMockUserDao({
        findById: vi.fn().mockResolvedValue({
          id: 'u1',
          username: 'testuser',
          displayName: 'Test',
          isBot: false,
        }),
      })
      const service = new MessageService({
        messageDao: messageDao as any,
        userDao: userDao as any,
        channelDao: {} as any,
        agentDao: {} as any,
        agentDashboardDao: {} as any,
      })

      const result = await service.update('msg1', 'u1', { content: longContent })
      expect(result.content).toBe(longContent)
    })
  })
})

describe('Bot admission to a Space', () => {
  it('requires an explicit allowance for a private Bot and denies tenants even when allowed', () => {
    const config = { botMode: 'private', allowedServerIds: ['s1'] }
    expect(botAdmissionError(config, 's2', 'owner')).toMatch(/allowlisted/)
    expect(botAdmissionError(config, 's1', 'owner')).toBeNull()
    expect(botAdmissionError(config, 's1', 'tenant')).toMatch(/tenants/)
  })
  it('requires an owner or a current rental even for a shareable Bot', () => {
    const config = { botMode: 'shareable' }
    expect(botAdmissionError(config, 's1', null)).toMatch(/owner or active tenant/)
    expect(botAdmissionError(config, 's1', 'tenant')).toBeNull()
    expect(botAdmissionError(config, 's2', 'owner')).toBeNull()
  })
})
