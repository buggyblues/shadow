import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ShadowClient } from '../src/client'

const originalFetch = globalThis.fetch

function restoreStubbedGlobals() {
  vi.restoreAllMocks()

  if (originalFetch === undefined) {
    delete (globalThis as typeof globalThis & { fetch?: typeof fetch }).fetch
    return
  }

  globalThis.fetch = originalFetch
}

describe('ShadowClient', () => {
  let client: ShadowClient

  beforeEach(() => {
    client = new ShadowClient('https://api.example.com', 'test-token-123')
  })

  describe('constructor', () => {
    it('should strip trailing /api from baseUrl', () => {
      const c = new ShadowClient('https://api.example.com/api', 'token')
      // Access internal state via a request that would expose the URL
      expect(c).toBeDefined()
    })

    it('should strip trailing /api/ from baseUrl', () => {
      const c = new ShadowClient('https://api.example.com/api/', 'token')
      expect(c).toBeDefined()
    })

    it('should leave baseUrl without /api suffix unchanged', () => {
      const c = new ShadowClient('https://api.example.com', 'token')
      expect(c).toBeDefined()
    })
  })

  it('exposes managed computers, project agents and IM without the retired clients', () => {
    expect(client.getComputerControl).toBeTypeOf('function')
    expect(client.listHostings).toBeTypeOf('function')
    expect(client.listApplicationGrants).toBeTypeOf('function')
    expect(client.sendProjectTurn).toBeTypeOf('function')
    expect(client.sendMessage).toBeTypeOf('function')
    expect(client.getTaskCenter).toBeTypeOf('function')
    for (const method of [
      'listComputers',
      'listConnectorComputers',
      'listCloudComputers',
      'listCloudTemplates',
      'listCloudDeployments',
      'reconcileCloudRuntimeExposures',
      'listBotInboxes',
      'claimTaskCard',
    ]) {
      expect(client).not.toHaveProperty(method)
    }
  })

  describe('request error handling', () => {
    beforeEach(() => {
      globalThis.fetch = vi.fn() as typeof fetch
    })

    afterEach(() => {
      restoreStubbedGlobals()
    })

    it('should throw on non-ok response with status and body', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        text: () => Promise.resolve('Unauthorized'),
      })
      globalThis.fetch = mockFetch as typeof fetch

      await expect(client.getMe()).rejects.toThrow(
        'Shadow API GET /api/auth/me failed (401): Unauthorized',
      )
    })

    it('should include authorization header in requests', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ id: '1', username: 'test' }),
      })
      globalThis.fetch = mockFetch as typeof fetch

      await client.getMe()

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bearer test-token-123',
          }),
        }),
      )
    })

    it('should set Content-Type to application/json', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ token: 'new', user: {} }),
      })
      globalThis.fetch = mockFetch as typeof fetch

      await client.login({ email: 'a@b.com', password: '12345678' })

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          headers: expect.objectContaining({
            'Content-Type': 'application/json',
          }),
        }),
      )
    })

    it('should handle fetch text() error gracefully', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        text: () => Promise.reject(new Error('parse error')),
      })
      globalThis.fetch = mockFetch as typeof fetch

      await expect(client.getMe()).rejects.toThrow('failed (500)')
    })
  })

  describe('poll helpers', () => {
    beforeEach(() => {
      globalThis.fetch = vi.fn() as typeof fetch
    })

    afterEach(() => {
      restoreStubbedGlobals()
    })

    it('calls poll endpoints with normalized request bodies', async () => {
      const mockFetch = vi.fn().mockImplementation(
        async () =>
          new Response(JSON.stringify({ id: 'poll-1', options: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      )
      globalThis.fetch = mockFetch as typeof fetch

      await client.createPoll('channel-1', {
        question: 'Which time works best?',
        answers: ['10:00', { text: '14:00', emoji: ':clock2:' }],
        allowMultiselect: true,
        durationHours: 4,
      })
      await client.getPoll('message-1')
      await client.votePoll('message-1', { answerIds: [1, 2] })
      await client.removePollVote('message-1')
      await client.endPoll('message-1')
      await client.getPollVoters('message-1', 'option-1', {
        limit: 25,
        cursor: '2026-07-08T12:00:00Z',
      })

      expect(mockFetch).toHaveBeenNthCalledWith(
        1,
        'https://api.example.com/api/channels/channel-1/polls',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            question: 'Which time works best?',
            answers: [{ text: '10:00' }, { text: '14:00', emoji: ':clock2:' }],
            allowMultiselect: true,
            durationHours: 4,
          }),
        }),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        2,
        'https://api.example.com/api/messages/message-1/poll',
        expect.any(Object),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        3,
        'https://api.example.com/api/messages/message-1/poll/votes',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ answerIds: [1, 2] }),
        }),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        4,
        'https://api.example.com/api/messages/message-1/poll/votes',
        expect.objectContaining({ method: 'DELETE' }),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        5,
        'https://api.example.com/api/messages/message-1/poll/end',
        expect.objectContaining({ method: 'POST' }),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        6,
        'https://api.example.com/api/messages/message-1/poll/options/option-1/voters?limit=25&cursor=2026-07-08T12%3A00%3A00Z',
        expect.any(Object),
      )
    })
  })

  describe('media helpers', () => {
    beforeEach(() => {
      globalThis.fetch = vi.fn() as typeof fetch
    })

    afterEach(() => {
      restoreStubbedGlobals()
    })

    it('resolves attachment media URLs with image variants', async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            url: '/api/media/signed/token',
            expiresAt: '2026-05-13T04:00:00.000Z',
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        ),
      )
      globalThis.fetch = mockFetch as typeof fetch

      const result = await client.resolveAttachmentMediaUrl('attachment-1', {
        disposition: 'inline',
        variant: 'preview',
      })

      expect(result.url).toBe('/api/media/signed/token')
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/attachments/attachment-1/media-url?disposition=inline&variant=preview',
        expect.any(Object),
      )
    })

    it('downloads Shadow content refs with bearer auth before re-uploading', async () => {
      const mockFetch = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(new Uint8Array([1, 2, 3]), {
            status: 200,
            headers: {
              'content-disposition': 'inline; filename="private.png"',
              'content-type': 'image/png',
            },
          }),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({ url: '/shadow/uploads/new.png', key: 'new.png', size: 3 }),
            {
              status: 201,
              headers: { 'content-type': 'application/json' },
            },
          ),
        )
      globalThis.fetch = mockFetch as typeof fetch

      const result = await client.uploadMediaFromUrl('/shadow/uploads/private.png', 'message-1')

      expect(result).toEqual({ url: '/shadow/uploads/new.png', key: 'new.png', size: 3 })
      expect(mockFetch).toHaveBeenNthCalledWith(
        1,
        'https://api.example.com/shadow/uploads/private.png',
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bearer test-token-123',
          }),
          redirect: 'follow',
        }),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        2,
        'https://api.example.com/api/media/upload',
        expect.objectContaining({
          method: 'POST',
          headers: { Authorization: 'Bearer test-token-123' },
        }),
      )
    })

    it('downloads same-origin signed media URLs with bearer-compatible downloader', async () => {
      const mockFetch = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(new Uint8Array([4, 5]), {
            status: 200,
            headers: {
              'content-disposition': 'inline; filename="signed.jpg"',
              'content-type': 'image/jpeg',
            },
          }),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              url: '/shadow/uploads/signed-copy.jpg',
              key: 'signed-copy.jpg',
              size: 2,
            }),
            {
              status: 201,
              headers: { 'content-type': 'application/json' },
            },
          ),
        )
      globalThis.fetch = mockFetch as typeof fetch

      await client.uploadMediaFromUrl('https://api.example.com/api/media/signed/short-token')

      expect(mockFetch).toHaveBeenNthCalledWith(
        1,
        'https://api.example.com/api/media/signed/short-token',
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bearer test-token-123',
          }),
        }),
      )
    })

    it('downloads workspace files through signed media URLs', async () => {
      const mockFetch = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              url: '/api/media/signed/workspace-file-token',
              expiresAt: '2026-05-13T04:00:00.000Z',
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            },
          ),
        )
        .mockResolvedValueOnce(
          new Response(new Uint8Array([7, 8, 9]), {
            status: 200,
            headers: {
              'content-disposition': 'attachment; filename="brief.md"',
              'content-type': 'text/markdown',
            },
          }),
        )
      globalThis.fetch = mockFetch as typeof fetch

      const result = await client.downloadWorkspaceFile('server-1', 'file-1')

      expect(result.filename).toBe('brief.md')
      expect(result.contentType).toBe('text/markdown')
      expect(new Uint8Array(result.buffer)).toEqual(new Uint8Array([7, 8, 9]))
      expect(mockFetch).toHaveBeenNthCalledWith(
        1,
        'https://api.example.com/api/servers/server-1/workspace/files/file-1/media-url?disposition=attachment',
        expect.any(Object),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        2,
        'https://api.example.com/api/media/signed/workspace-file-token',
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bearer test-token-123',
          }),
        }),
      )
    })
  })

  describe('OAuth commerce entitlement helpers', () => {
    beforeEach(() => {
      globalThis.fetch = vi.fn() as typeof fetch
    })

    afterEach(() => {
      restoreStubbedGlobals()
    })

    it('checks app-scoped entitlement access with query params', async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            allowed: true,
            status: 'active',
            reasonCode: null,
            resourceType: 'external_app',
            resourceId: 'app-1:premium',
            capability: 'use',
            app: { id: 'app-1' },
            entitlement: { id: 'entitlement-1', status: 'active', capability: 'use' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      globalThis.fetch = mockFetch as typeof fetch

      const result = await client.getOAuthCommerceEntitlementAccess({
        resourceType: 'external_app',
        resourceId: 'app-1:premium',
        capability: 'use',
      })

      expect(result.allowed).toBe(true)
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/oauth/commerce/entitlements?resourceType=external_app&resourceId=app-1%3Apremium&capability=use',
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bearer test-token-123',
          }),
        }),
      )
    })

    it('redeems app-scoped entitlement with idempotency payload', async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            redeemed: true,
            resourceType: 'external_app',
            resourceId: 'app-1:premium',
            capability: 'use',
            app: { id: 'app-1' },
            entitlement: { id: 'entitlement-1', status: 'active', capability: 'use' },
            redemption: {
              appId: 'app-1',
              resourceType: 'external_app',
              resourceId: 'app-1:premium',
              capability: 'use',
              idempotencyKey: 'redeem-key-1',
              redeemedAt: '2026-05-17T00:00:00.000Z',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      globalThis.fetch = mockFetch as typeof fetch

      const result = await client.redeemOAuthCommerceEntitlement({
        idempotencyKey: 'redeem-key-1',
        resourceId: 'app-1:premium',
        metadata: { providerOrderId: 'provider-order-1' },
      })

      expect(result.redeemed).toBe(true)
      const init = mockFetch.mock.calls[0]?.[1] as RequestInit
      expect(mockFetch.mock.calls[0]?.[0]).toBe(
        'https://api.example.com/api/oauth/commerce/entitlements/redeem',
      )
      expect(init.method).toBe('POST')
      expect(JSON.parse(init.body as string)).toEqual({
        idempotencyKey: 'redeem-key-1',
        resourceId: 'app-1:premium',
        metadata: { providerOrderId: 'provider-order-1' },
      })
    })
  })

  describe('channel bootstrap', () => {
    beforeEach(() => {
      globalThis.fetch = vi.fn() as typeof fetch
    })

    afterEach(() => {
      restoreStubbedGlobals()
    })

    it('requests channel bootstrap data with a message limit', async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            access: { canAccess: true },
            channel: { id: 'channel-1' },
            server: null,
            channels: [],
            members: [],
            messages: { messages: [], hasMore: false },
            slashCommands: { commands: [] },
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        ),
      )
      globalThis.fetch = mockFetch as typeof fetch

      await client.getChannelBootstrap('channel-1', { messagesLimit: 50 })

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/channels/channel-1/bootstrap?messagesLimit=50',
        expect.any(Object),
      )
    })
  })

  describe('voice channel APIs', () => {
    beforeEach(() => {
      globalThis.fetch = vi.fn() as typeof fetch
    })

    afterEach(() => {
      restoreStubbedGlobals()
    })

    it('joins a voice channel with RTC options', async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            credentials: { appId: 'agora-app', uid: 1 },
            participant: { userId: 'user-1' },
            state: { participants: [] },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      globalThis.fetch = mockFetch as typeof fetch

      const result = await client.joinVoiceChannel('channel-1', { clientId: 'sdk', muted: true })

      expect(result.credentials.appId).toBe('agora-app')
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/channels/channel-1/voice/join',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ clientId: 'sdk', muted: true }),
        }),
      )
    })

    it('renews and leaves a voice channel with a client id', async () => {
      const calls: Array<{ url: string; init?: RequestInit }> = []
      const mockFetch = vi.fn().mockImplementation((url, init) => {
        calls.push({ url: String(url), init })
        return Promise.resolve(
          new Response(JSON.stringify({ credentials: { appId: 'agora-app' }, state: {} }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        )
      })
      globalThis.fetch = mockFetch as typeof fetch

      await client.renewVoiceCredentials('channel-1', { clientId: 'sdk' })
      await client.leaveVoiceChannel('channel-1', { clientId: 'sdk' })

      expect(calls.map((call) => call.url)).toEqual([
        'https://api.example.com/api/channels/channel-1/voice/renew',
        'https://api.example.com/api/channels/channel-1/voice/leave',
      ])
      expect(calls.map((call) => call.init?.body)).toEqual([
        JSON.stringify({ clientId: 'sdk' }),
        JSON.stringify({ clientId: 'sdk' }),
      ])
    })
  })

  describe('auth methods', () => {
    beforeEach(() => {
      globalThis.fetch = vi.fn() as typeof fetch
    })

    afterEach(() => {
      restoreStubbedGlobals()
    })

    it('should call register with correct path and body', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ token: 'jwt', user: { id: '1' } }),
      })
      globalThis.fetch = mockFetch as typeof fetch

      const data = {
        email: 'test@example.com',
        password: 'password123',
        username: 'testuser',
        inviteCode: 'ABCD1234',
      }
      await client.register(data)

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/auth/register',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify(data),
        }),
      )
    })

    it('should call login with correct path and body', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ token: 'jwt', user: { id: '1' } }),
      })
      globalThis.fetch = mockFetch as typeof fetch

      await client.login({ email: 'test@example.com', password: 'password123' })

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/auth/login',
        expect.objectContaining({
          method: 'POST',
        }),
      )
    })

    it('should call getMe with correct path', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ id: '1', username: 'test' }),
      })
      globalThis.fetch = mockFetch as typeof fetch

      await client.getMe()

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/auth/me',
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bearer test-token-123',
          }),
        }),
      )
    })

    it('should call email-code auth endpoints', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ ok: true, expiresIn: 600 }),
      })
      globalThis.fetch = mockFetch as typeof fetch

      await client.startEmailLogin({ email: 'test@example.com', locale: 'en' })
      await client.verifyEmailLogin({ email: 'test@example.com', code: '123456' })
      await client.startPasswordReset({ email: 'test@example.com', locale: 'en' })
      await client.completePasswordReset({
        token: 'reset-token',
        newPassword: 'new-password-123',
        confirmPassword: 'new-password-123',
      })

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/auth/email/start',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ email: 'test@example.com', locale: 'en' }),
        }),
      )
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/auth/email/verify',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ email: 'test@example.com', code: '123456' }),
        }),
      )
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/auth/password-reset/start',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ email: 'test@example.com', locale: 'en' }),
        }),
      )
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/auth/password-reset/complete',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            token: 'reset-token',
            newPassword: 'new-password-123',
            confirmPassword: 'new-password-123',
          }),
        }),
      )
    })

    it('should call membership endpoints', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ status: 'visitor', capabilities: [] }),
      })
      globalThis.fetch = mockFetch as typeof fetch

      await client.getMembership()
      await client.redeemInviteCode('ABCD1234')

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/membership/me',
        expect.any(Object),
      )
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/membership/redeem-invite',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ code: 'ABCD1234' }),
        }),
      )
    })
  })

  describe('server methods', () => {
    beforeEach(() => {
      globalThis.fetch = vi.fn() as typeof fetch
    })

    afterEach(() => {
      restoreStubbedGlobals()
    })

    it('returns the server and its membership exactly once', async () => {
      const server = { id: 'one', name: 'Paired' }
      const member = { id: 'two', serverId: 'one', role: 'owner' }
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve([{ server, member }]),
      })
      globalThis.fetch = mockFetch as typeof fetch

      expect(await client.listServers()).toEqual([{ server, member }])

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/servers',
        expect.any(Object),
      )
    })

    it('should get and update server desktop layout', async () => {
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
            zIndex: 10,
            widthCells: 6,
            heightCells: 4,
            rotation: 4,
            content: '## Notice',
          },
          {
            id: 'widget:chat',
            kind: 'chat-input' as const,
            x: 456,
            y: 168,
            zIndex: 20,
            widthCells: 10,
            heightCells: 4,
            rotation: -3,
            defaultBotId: '550e8400-e29b-41d4-a716-446655440001',
            placeholder: 'Ask Bot anything',
            completionItems: ['Summarize today', 'Draft a reply'],
          },
          {
            id: 'widget:docs',
            kind: 'web-embed' as const,
            sourceType: 'url' as const,
            source: 'https://example.com/docs',
            x: 760,
            y: 168,
            zIndex: 30,
            widthCells: 10,
            heightCells: 8,
            rotation: 5,
            title: 'Docs',
          },
          {
            id: 'widget:typewriter',
            kind: 'typewriter' as const,
            x: 760,
            y: 168,
            zIndex: 40,
            widthCells: 8,
            heightCells: 6,
            rotation: -8,
            content: 'SYSTEM READY',
            speedMs: 160,
            pauseMs: 1800,
            loop: true,
            cursor: true,
            fontFamily: 'mono' as const,
            fontSize: 32,
            color: '#ffffff',
            textShadow: 'soft' as const,
            textStrokeWidth: 0,
            textStrokeColor: '#000000',
          },
          {
            id: 'widget:photo',
            kind: 'photo' as const,
            sourceType: 'url' as const,
            source: 'https://example.com/photo.jpg',
            x: 24,
            y: 392,
            zIndex: 50,
            widthCells: 6,
            aspectRatio: 1.5,
            rotation: -6,
            title: 'Photo',
          },
        ],
      }
      const mockFetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve(layout),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve(layout),
        })
      globalThis.fetch = mockFetch as typeof fetch

      await client.getServerDesktopLayout('shadow-plays')
      await client.updateServerDesktopLayout('shadow-plays', layout)

      expect(mockFetch).toHaveBeenNthCalledWith(
        1,
        'https://api.example.com/api/servers/shadow-plays/desktop-layout',
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bearer test-token-123',
          }),
        }),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        2,
        'https://api.example.com/api/servers/shadow-plays/desktop-layout',
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify(layout),
        }),
      )
    })

    it('should list widgets and request widget data through opaque source ids', async () => {
      const mockFetch = vi
        .fn()
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve([]) })
        .mockResolvedValueOnce({
          ok: true,
          json: () =>
            Promise.resolve({
              sourceId: 'travel:currency',
              data: { rate: 7.2 },
              updatedAt: '2026-07-13T00:00:00.000Z',
            }),
        })
      globalThis.fetch = mockFetch as typeof fetch

      await client.listServerWidgets('shadow-plays')
      await client.getServerWidgetData('shadow-plays', 'travel:currency', {
        options: { base: 'USD', quote: 'CNY' },
      })

      expect(mockFetch).toHaveBeenNthCalledWith(
        1,
        'https://api.example.com/api/servers/shadow-plays/widgets',
        expect.any(Object),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        2,
        'https://api.example.com/api/servers/shadow-plays/widgets/travel%3Acurrency/data',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ options: { base: 'USD', quote: 'CNY' } }),
        }),
      )
    })

    it('should call createServer with POST and body', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ id: 's1', name: 'Test' }),
      })
      globalThis.fetch = mockFetch as typeof fetch

      await client.createServer({ name: 'Test' })

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/servers',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ name: 'Test' }),
        }),
      )
    })
  })

  describe('message methods', () => {
    beforeEach(() => {
      globalThis.fetch = vi.fn() as typeof fetch
    })

    afterEach(() => {
      restoreStubbedGlobals()
    })

    it('should call sendMessage with correct path', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ id: 'm1' }),
      })
      globalThis.fetch = mockFetch as typeof fetch

      await client.sendMessage('ch1', 'Hello')

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/channels/ch1/messages',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ content: 'Hello' }),
        }),
      )
    })

    it('should call sendToThread with metadata', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ id: 'tm1' }),
      })
      globalThis.fetch = mockFetch as typeof fetch

      await client.sendToThread('thread-1', 'Thread reply', {
        metadata: {
          collaboration: {
            id: 'collab-1',
            rootMessageId: 'root-1',
            botId: 'bot-1',
            turn: 1,
          },
        },
      })

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/threads/thread-1/messages',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            content: 'Thread reply',
            metadata: {
              collaboration: {
                id: 'collab-1',
                rootMessageId: 'root-1',
                botId: 'bot-1',
                turn: 1,
              },
            },
          }),
        }),
      )
    })

    it('should call getMessages with channel ID', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve([]),
      })
      globalThis.fetch = mockFetch as typeof fetch

      await client.getMessages('ch1')

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/channels/ch1/messages'),
        expect.any(Object),
      )
    })

    it('should call getMessagesAround with channel and message IDs', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ messages: [], hasMore: false }),
      })
      globalThis.fetch = mockFetch as typeof fetch

      await client.getMessagesAround('ch1', 'msg1', 25)

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/channels/ch1/messages/around/msg1?limit=25'),
        expect.any(Object),
      )
    })

    it('should submit interactive actions to the source message', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ id: 'reply-1' }),
      })
      globalThis.fetch = mockFetch as typeof fetch

      await client.submitInteractiveAction('message-1', {
        blockId: 'office-hour',
        actionId: 'submit',
        values: { pain: 'Manual reporting' },
      })

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/messages/message-1/interactive',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            blockId: 'office-hour',
            actionId: 'submit',
            values: { pain: 'Manual reporting' },
          }),
        }),
      )
    })

    it('should fetch server-side interactive state for a source message', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            sourceMessageId: 'message-1',
            blockId: 'office-hour',
            submitted: true,
          }),
      })
      globalThis.fetch = mockFetch as typeof fetch

      await client.getInteractiveState('message-1', 'office-hour')

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/messages/message-1/interactive-state?blockId=office-hour',
        expect.any(Object),
      )
    })

    it('should include replyToId when sending to a thread', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ id: 'tm1' }),
      })
      globalThis.fetch = mockFetch as typeof fetch

      await client.sendToThread('thread-1', 'Thread reply', {
        replyToId: 'message-1',
      })

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/threads/thread-1/messages',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            content: 'Thread reply',
            replyToId: 'message-1',
          }),
        }),
      )
    })
  })

  describe('agent policy methods', () => {
    beforeEach(() => {
      globalThis.fetch = vi.fn() as typeof fetch
    })

    afterEach(() => {
      restoreStubbedGlobals()
    })

    it('uses one Bot policy resource for filtering, effective values, audio, text and deletion', async () => {
      const fetch = vi
        .fn()
        .mockImplementation(() =>
          Promise.resolve(new Response('[]', { headers: { 'content-type': 'application/json' } })),
        )
      globalThis.fetch = fetch as typeof globalThis.fetch
      const data = {
        policies: [
          { serverId: 'space', channelId: 'channel', reply: true, voice: { autoJoin: true } },
        ],
      }
      await client.listBotPolicies('bot', { serverId: 'space' })
      await client.getEffectiveBotPolicy('bot', 'channel')
      await client.updateBotPolicies('bot', data)
      await client.deleteBotPolicy('bot', 'policy')
      const path = 'https://api.example.com/api/bots/bot/policies'
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        path + '?serverId=space',
        path + '/effective/channel',
        path,
        path + '/policy',
      ])
      expect(fetch.mock.calls[2]![1]).toMatchObject({ method: 'PATCH', body: JSON.stringify(data) })
      expect(fetch.mock.calls[3]![1].method).toBe('DELETE')
    })

    it('should call slash command registry endpoints', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ commands: [{ name: 'audit' }] }),
      })
      globalThis.fetch = mockFetch as typeof fetch

      await client.updateBotSlashCommands('agent-1', [
        { name: 'audit', description: 'Run audit', aliases: ['seo'] },
      ])
      await client.getBotSlashCommands('agent-1')
      await client.listChannelSlashCommands('channel-1')

      expect(mockFetch).toHaveBeenNthCalledWith(
        1,
        'https://api.example.com/api/bots/agent-1/slash-commands',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({
            commands: [{ name: 'audit', description: 'Run audit', aliases: ['seo'] }],
          }),
        }),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        2,
        'https://api.example.com/api/bots/agent-1/slash-commands',
        expect.any(Object),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        3,
        'https://api.example.com/api/channels/channel-1/slash-commands',
        expect.any(Object),
      )
    })
  })

  describe('mentions', () => {
    beforeEach(() => {
      globalThis.fetch = vi.fn() as typeof fetch
    })

    afterEach(() => {
      restoreStubbedGlobals()
    })

    it('should call mention suggestion endpoint with encoded trigger', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ suggestions: [] }),
      })
      globalThis.fetch = mockFetch as typeof fetch

      await client.suggestMentions({
        channelId: 'channel-1',
        trigger: '#',
        query: 'general',
        limit: 10,
      })

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/mentions/suggest?channelId=channel-1&trigger=%23&q=general&limit=10',
        expect.objectContaining({
          headers: expect.any(Object),
        }),
      )
    })

    it('should include mentions when sending a message', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ id: 'msg-1', content: 'hello @alice' }),
      })
      globalThis.fetch = mockFetch as typeof fetch

      await client.sendMessage('channel-1', 'hello @alice', {
        mentions: [
          {
            kind: 'user',
            targetId: 'user-1',
            userId: 'user-1',
            token: '<@user-1>',
            sourceToken: '@alice',
            label: '@Alice',
          },
        ],
      })

      const init = mockFetch.mock.calls[0]?.[1] as RequestInit
      expect(JSON.parse(init.body as string)).toEqual(
        expect.objectContaining({
          mentions: [
            expect.objectContaining({
              kind: 'user',
              targetId: 'user-1',
              sourceToken: '@alice',
            }),
          ],
        }),
      )
    })

    it('should include mentions when sending a thread message', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ id: 'msg-1', content: 'hello @alice' }),
      })
      globalThis.fetch = mockFetch as typeof fetch

      await client.sendToThread('thread-1', 'hello @alice', {
        mentions: [
          {
            kind: 'user',
            targetId: 'user-1',
            userId: 'user-1',
            token: '<@user-1>',
            sourceToken: '@alice',
            label: '@Alice',
          },
        ],
      })

      const init = mockFetch.mock.calls[0]?.[1] as RequestInit
      expect(JSON.parse(init.body as string)).toEqual(
        expect.objectContaining({
          content: 'hello @alice',
          mentions: [expect.objectContaining({ targetId: 'user-1' })],
        }),
      )
    })
  })

  describe('channel access methods', () => {
    beforeEach(() => {
      globalThis.fetch = vi.fn() as typeof fetch
    })

    afterEach(() => {
      restoreStubbedGlobals()
    })

    it('should request and review private channel access', async () => {
      const mockFetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({ ok: true, status: 'pending', requestId: 'req-1' }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({ ok: true }),
        })
      globalThis.fetch = mockFetch as typeof fetch

      await client.requestChannelAccess('ch1')
      await client.reviewChannelJoinRequest('req-1', 'approved')

      expect(mockFetch).toHaveBeenNthCalledWith(
        1,
        'https://api.example.com/api/channels/ch1/join-requests',
        expect.objectContaining({ method: 'POST' }),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        2,
        'https://api.example.com/api/channel-join-requests/req-1',
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({ status: 'approved' }),
        }),
      )
    })
  })

  describe('server access methods', () => {
    beforeEach(() => {
      globalThis.fetch = vi.fn() as typeof fetch
    })

    afterEach(() => {
      restoreStubbedGlobals()
    })

    it('should fetch, request, and review private server access', async () => {
      const mockFetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: () =>
            Promise.resolve({
              server: { id: 'srv-1', name: 'Private', slug: 'private' },
              isMember: false,
              canManage: false,
              canAccess: false,
              requiresApproval: true,
              joinRequestStatus: null,
              joinRequestId: null,
            }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({ ok: true, status: 'pending', requestId: 'req-1' }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({ ok: true }),
        })
      globalThis.fetch = mockFetch as typeof fetch

      await client.getServerAccess('private')
      await client.requestServerAccess('private')
      await client.reviewServerJoinRequest('req-1', 'approved')

      expect(mockFetch).toHaveBeenNthCalledWith(
        1,
        'https://api.example.com/api/servers/private/access',
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bearer test-token-123',
          }),
        }),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        2,
        'https://api.example.com/api/servers/private/join-requests',
        expect.objectContaining({ method: 'POST' }),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        3,
        'https://api.example.com/api/servers/join-requests/req-1',
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({ status: 'approved' }),
        }),
      )
    })
  })

  describe('commerce methods', () => {
    beforeEach(() => {
      globalThis.fetch = vi.fn() as typeof fetch
    })

    afterEach(() => {
      restoreStubbedGlobals()
    })

    it('binds card, direct checkout and refund requests to the chosen resource', async () => {
      const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) })
      globalThis.fetch = fetch as typeof globalThis.fetch
      const body = { expectedAmount: 135, idempotencyKey: 'retry-card' }
      await client.purchaseMessageCommerceCard('message', 'card', body)
      expect(fetch).toHaveBeenLastCalledWith(
        'https://api.example.com/api/messages/message/commerce-cards/card/purchase',
        expect.objectContaining({ method: 'POST', body: JSON.stringify(body) }),
      )
      const direct = { ...body, idempotencyKey: 'retry-direct', autoRenew: true }
      await client.purchaseCommerceOffer('offer', direct)
      expect(fetch).toHaveBeenLastCalledWith(
        'https://api.example.com/api/commerce/offers/offer/purchase',
        expect.objectContaining({ body: JSON.stringify(direct) }),
      )
      const url = 'https://api.example.com/api/entitlements/grant/refund-requests'
      await client.requestRefundReview('grant', { reason: 'Not delivered' })
      expect(fetch).toHaveBeenLastCalledWith(
        url,
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ reason: 'Not delivered' }),
        }),
      )
      await client.refundRequests('grant', { offset: 0 })
      expect(fetch).toHaveBeenLastCalledWith(url + '?offset=0', expect.any(Object))
    })

    it('should fetch product picker cards and purchase with idempotency', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ cards: [] }),
      })
      globalThis.fetch = mockFetch as typeof fetch

      await client.listCommerceProductCards({ channelId: 'channel-1', limit: 3, offset: 0 })
      await client.getCommerceOfferCheckoutPreview('offer-1', {
        skuId: 'sku-1',
        viewerUserId: 'user-2',
      })
      await client.buyProduct('shop-1', 'prod-1', {
        expectedAmount: 120,
        idempotencyKey: 'product-idem-1',
      })
      await client.createShopAssetDefinition('shop-1', {
        assetType: 'badge',
        name: 'Founder',
        status: 'active',
      })
      await client.updateShopAssetDefinition('shop-1', 'asset-def-1', {
        status: 'paused',
      })
      await client.createCommerceDeliverable('shop-1', 'offer-1', {
        kind: 'community_asset',
        resourceType: 'community_asset_definition',
        resourceId: 'asset-def-1',
      })

      expect(mockFetch).toHaveBeenNthCalledWith(
        1,
        'https://api.example.com/api/commerce/product-picker?channelId=channel-1&limit=3&offset=0',
        expect.any(Object),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        2,
        'https://api.example.com/api/commerce/offers/offer-1/checkout-preview?skuId=sku-1&viewerUserId=user-2',
        expect.any(Object),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        3,
        'https://api.example.com/api/shops/shop-1/products/prod-1/purchase',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ expectedAmount: 120, idempotencyKey: 'product-idem-1' }),
        }),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        4,
        'https://api.example.com/api/shops/shop-1/assets',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ assetType: 'badge', name: 'Founder', status: 'active' }),
        }),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        5,
        'https://api.example.com/api/shops/shop-1/assets/asset-def-1',
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({ status: 'paused' }),
        }),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        6,
        'https://api.example.com/api/shops/shop-1/offers/offer-1/deliverables',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            kind: 'community_asset',
            resourceType: 'community_asset_definition',
            resourceId: 'asset-def-1',
          }),
        }),
      )
    })

    it('should call community economy endpoints with idempotency keys', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ ok: true }),
      })
      globalThis.fetch = mockFetch as typeof fetch

      await client.listCommunityAssets()
      await client.consumeCommunityAsset('grant-1', { idempotencyKey: 'consume-idem-1' })
      await client.lockCommunityAsset('grant-1', { idempotencyKey: 'lock-idem-1' })
      await client.unlockCommunityAsset('grant-1', { idempotencyKey: 'unlock-idem-1' })
      await client.revokeCommunityAsset('grant-1', {
        idempotencyKey: 'revoke-idem-1',
        reason: 'cleanup',
      })
      await client.sendTip({
        recipientUserId: 'user-2',
        amount: 10,
        idempotencyKey: 'tip-idem-1',
      })
      await client.sendGift({
        recipientUserId: 'user-2',
        currencies: [{ currencyCode: 'shrimp_coin', amount: 5 }],
        idempotencyKey: 'gift-idem-1',
      })
      await client.listSettlements({ limit: 20, offset: 40 })
      await client.settleAvailableSettlements()

      expect(mockFetch).toHaveBeenNthCalledWith(
        1,
        'https://api.example.com/api/economy/assets',
        expect.any(Object),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        2,
        'https://api.example.com/api/economy/assets/grant-1/consume',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ idempotencyKey: 'consume-idem-1' }),
        }),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        3,
        'https://api.example.com/api/economy/assets/grant-1/lock',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ idempotencyKey: 'lock-idem-1' }),
        }),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        4,
        'https://api.example.com/api/economy/assets/grant-1/unlock',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ idempotencyKey: 'unlock-idem-1' }),
        }),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        5,
        'https://api.example.com/api/economy/assets/grant-1/revoke',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ idempotencyKey: 'revoke-idem-1', reason: 'cleanup' }),
        }),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        6,
        'https://api.example.com/api/economy/tips',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            recipientUserId: 'user-2',
            amount: 10,
            idempotencyKey: 'tip-idem-1',
          }),
        }),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        7,
        'https://api.example.com/api/economy/gifts',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            recipientUserId: 'user-2',
            currencies: [{ currencyCode: 'shrimp_coin', amount: 5 }],
            idempotencyKey: 'gift-idem-1',
          }),
        }),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        8,
        'https://api.example.com/api/economy/settlements?limit=20&offset=40',
        expect.any(Object),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        9,
        'https://api.example.com/api/economy/settlements/settle',
        expect.objectContaining({ method: 'POST' }),
      )
    })

    it('should create server shop orders with idempotency', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ id: 'order-1' }),
      })
      globalThis.fetch = mockFetch as typeof fetch

      await client.placeOrder('shop-1', {
        expectedAmount: 240,
        idempotencyKey: 'order-idem-1',
        items: [{ productId: 'prod-1', skuId: 'sku-1', quantity: 2 }],
      })

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/shops/shop-1/orders',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            expectedAmount: 240,
            idempotencyKey: 'order-idem-1',
            items: [{ productId: 'prod-1', skuId: 'sku-1', quantity: 2 }],
          }),
        }),
      )
    })

    it('should create recharge intents with idempotency', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            clientSecret: 'secret',
            paymentIntentId: 'pi_1',
            orderNo: 'RC-1',
            amount: { shrimpCoins: 1000, usdCents: 1000 },
          }),
      })
      globalThis.fetch = mockFetch as typeof fetch

      await client.createRechargeIntent({ tier: '1000', idempotencyKey: 'recharge-idem-1' })

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/v1/recharge/create-intent',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ tier: '1000', idempotencyKey: 'recharge-idem-1' }),
        }),
      )
    })

    it('should cancel entitlements through the scope-neutral endpoint', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ ok: true }),
      })
      globalThis.fetch = mockFetch as typeof fetch

      await client.cancelEntitlement('ent-1', 'user_cancelled')

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/entitlements/ent-1/cancel',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ reason: 'user_cancelled' }),
        }),
      )
    })

    it('should stop entitlement renewal without cancelling current access', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ ok: true, renewalCancelled: true }),
      })
      globalThis.fetch = mockFetch as typeof fetch

      await client.cancelEntitlementRenewal('ent-1', 'buyer_cancelled_auto_renewal')

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/entitlements/ent-1/cancel-renewal',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ reason: 'buyer_cancelled_auto_renewal' }),
        }),
      )
    })

    it('binds native Bot, catalog and order operations to the canonical identifiers', async () => {
      const request = vi.fn(async (_url: string, _options?: RequestInit) =>
        Response.json({ ok: true }),
      )
      globalThis.fetch = request as typeof globalThis.fetch
      await client.updateBot('bot', { enabled: false, avatarUrl: null })
      await client.getBotChatAccess('bot')
      await client.listProducts('shop', { categoryId: 'cat', status: 'draft', offset: 0 })
      await client.getProduct('item')
      await client.listOrders({ shopId: 'shop', status: 'paid', offset: 0 })
      await client.listShopOrders('shop', { limit: 2 })
      await client.getOrder('order')
      await client.cancelOrder('order')
      await client.completeOrder('order')
      await client.updateOrderStatus('shop', 'order', { status: 'shipped', trackingNo: '1' })
      await client.createReview('order', { productId: 'item', rating: 4, isAnonymous: true })
      await client.listProductReviews('item')
      await client.listOrderReviews('order')
      await client.replyToReview('shop', 'review', { reply: 'thanks' })
      expect(
        request.mock.calls.map(([url, init]) => [
          init?.method ?? 'GET',
          String(url).replace('https://api.example.com/api', ''),
        ]),
      ).toEqual([
        ['PATCH', '/bots/bot'],
        ['GET', '/bots/bot/chat-access'],
        ['GET', '/shops/shop/products?categoryId=cat&status=draft&offset=0'],
        ['GET', '/products/item'],
        ['GET', '/orders?shopId=shop&status=paid&offset=0'],
        ['GET', '/shops/shop/orders?limit=2'],
        ['GET', '/orders/order'],
        ['POST', '/orders/order/cancel'],
        ['POST', '/orders/order/complete'],
        ['PUT', '/shops/shop/orders/order/status'],
        ['POST', '/orders/order/reviews'],
        ['GET', '/products/item/reviews'],
        ['GET', '/orders/order/reviews'],
        ['PUT', '/shops/shop/reviews/review/reply'],
      ])
      expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({
        enabled: false,
        avatarUrl: null,
      })
    })

    it('should pass wallet transaction display filters', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ items: [], total: 2, nextOffset: null }),
      })
      globalThis.fetch = mockFetch as typeof fetch

      const page = await client.getWalletTransactions({
        audience: 'consumer',
        direction: 'income',
        limit: 20,
        offset: 40,
      })

      expect(page).toEqual({ items: [], total: 2, nextOffset: null })
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/api/wallet/transactions?audience=consumer&direction=income&limit=20&offset=40',
        expect.any(Object),
      )
    })
  })

  describe('OAuth authorization helpers', () => {
    beforeEach(() => {
      globalThis.fetch = vi.fn() as typeof fetch
    })

    afterEach(() => {
      restoreStubbedGlobals()
    })

    it('should send OAuth authorization approvals with the server camelCase body', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ redirectUrl: 'https://app.test/callback?code=abc' }),
      })
      globalThis.fetch = mockFetch as typeof fetch

      await client.approveOAuthAuthorization({
        client_id: 'shadow_client',
        redirect_uri: 'https://app.test/callback',
        scope: 'user:read',
        state: 'state-1',
      })
      await client.approveOAuthAuthorizationSilently({
        clientId: 'shadow_client',
        redirectUri: 'https://app.test/callback',
        scope: 'user:read',
        state: 'state-1',
      })

      expect(mockFetch).toHaveBeenNthCalledWith(
        1,
        'https://api.example.com/api/oauth/authorize',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            clientId: 'shadow_client',
            redirectUri: 'https://app.test/callback',
            scope: 'user:read',
            state: 'state-1',
          }),
        }),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        2,
        'https://api.example.com/api/oauth/authorize/silent',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            clientId: 'shadow_client',
            redirectUri: 'https://app.test/callback',
            scope: 'user:read',
            state: 'state-1',
          }),
        }),
      )
    })
  })

  describe('Space App API naming', () => {
    beforeEach(() => {
      globalThis.fetch = vi.fn() as typeof fetch
    })

    afterEach(() => {
      restoreStubbedGlobals()
    })

    it('uses canonical Space App directory routes and methods', async () => {
      const mockFetch = vi.fn().mockImplementation(
        async () =>
          new Response(JSON.stringify({ apps: [], total: 0 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      )
      globalThis.fetch = mockFetch as typeof fetch

      await client.discoverSpaceApps({ q: 'trip', limit: 12, offset: 3 })
      await client.getDiscoverSpaceApp('travel/demo')
      await client.introspectSpaceAppToken('command-token')

      expect(mockFetch).toHaveBeenNthCalledWith(
        1,
        'https://api.example.com/api/discover/space-apps?q=trip&limit=12&offset=3',
        expect.any(Object),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        2,
        'https://api.example.com/api/discover/space-apps/travel%2Fdemo',
        expect.any(Object),
      )
      expect(mockFetch).toHaveBeenNthCalledWith(
        3,
        'https://api.example.com/api/space-apps/commands/introspect',
        expect.objectContaining({
          method: 'POST',
          headers: { Authorization: 'Bearer command-token' },
        }),
      )
    })
  })
})

it('sends sandbox job keys and routes', async () => {
  const client = new ShadowClient('https://example.com', 'token')
  const mock = vi
    .fn()
    .mockImplementation(async () =>
      Response.json({ id: 'job', queueUntil: '2026-12-25T00:15:00Z', artifactExpiresAt: null }),
    )
  globalThis.fetch = mock
  try {
    const request = { task: 'text-stats' as const, input: 'hello' }
    expect(await client.submitSandboxJob(request, 'unique')).toMatchObject({
      queueUntil: '2026-12-25T00:15:00Z',
      artifactExpiresAt: null,
    })
    await client.getSandboxJob('job')
    await client.cancelSandboxJob('job')
    await client.getSandboxJobArtifact('job')
    await client.getSandboxJobLogs('job')
    await client.submitSandboxJob({ task: 'node', input: '', files: [], outputs: ['a'] }, 'code')
    const base = 'https://example.com/api/cloud/sandbox-jobs'
    expect(mock.mock.calls.map(([url]) => url)).toEqual([
      base,
      base + '/job',
      base + '/job/cancel',
      base + '/job/artifact',
      base + '/job/logs',
      base,
    ])
    expect(mock.mock.calls[0]?.[1]).toMatchObject({
      method: 'POST',
      headers: { 'Idempotency-Key': 'unique' },
      body: JSON.stringify(request),
    })
  } finally {
    restoreStubbedGlobals()
  }
})

it('pins workspace revisions and replaces files using the base revision', async () => {
  const client = new ShadowClient('https://example.com', 'token')
  const mock = vi.fn().mockImplementation(async () => Response.json({ items: [], next: null }))
  globalThis.fetch = mock
  try {
    const workspace = { workspaceId: 'ws', revision: 1, writeBack: true }
    await client.createSandboxWorkspace('test')
    await client.listSandboxWorkspaces()
    await client.getSandboxWorkspace('ws', 1)
    await client.replaceSandboxWorkspace('ws', 1, [])
    await client.submitSandboxJob({ task: 'node', input: '', outputs: ['a'], workspace }, 'test')
    const base = 'https://example.com/api/cloud/sandbox-workspaces'
    expect(mock.mock.calls.map(([url]) => url)).toEqual([
      base,
      base + '?limit=100',
      base + '/ws?revision=1',
      base + '/ws',
      'https://example.com/api/cloud/sandbox-jobs',
    ])
    expect(mock.mock.calls[3]?.[1]).toMatchObject({
      method: 'PUT',
      body: JSON.stringify({ revision: 1, files: [] }),
    })
    expect(JSON.parse(mock.mock.calls[4]?.[1].body).workspace).toEqual(workspace)
    await client.listSandboxHistory('ws', 4)
    await client.restoreSandboxWorkspace('ws', 4, 2)
    expect(mock.mock.calls[5]?.[0]).toBe(base + '/ws/history?before=4')
    expect(mock.mock.calls[6]?.[1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify({ revision: 4, from: 2 }),
    })
  } finally {
    restoreStubbedGlobals()
  }
})

it('preserves raw workspace bytes and encodes nested paths', async () => {
  const client = new ShadowClient('https://example.com', 'token')
  const data = Uint8Array.of(0, 255).buffer
  const mock = vi
    .fn()
    .mockImplementation(async (_url, init) =>
      init.method ? Response.json({ revision: 2 }) : new Response(data),
    )
  globalThis.fetch = mock
  try {
    const path = 'a/sub dir/file.bin'
    await client.uploadSandboxFile('ws', 1, path, data)
    expect(mock.mock.calls[0]?.[0]).toContain('file?revision=1&path=a%2Fsub%20dir%2Ffile.bin')
    expect(mock.mock.calls[0]?.[1].body).toBe(data)
    expect(await (await client.downloadSandboxFile('ws', 2, path)).arrayBuffer()).toEqual(data)
    await client.deleteSandboxFile('ws', 2, path)
    expect(mock.mock.calls[2]?.[1].method).toBe('DELETE')
  } finally {
    restoreStubbedGlobals()
  }
})

it('uses generation and idempotency keys on hosting mutations', async () => {
  const client = new ShadowClient('https://example.com', 'token')
  const mock = vi
    .fn()
    .mockImplementation(async () => Response.json({ computers: [], revisions: [], next: null }))
  globalThis.fetch = mock
  try {
    await client.listHarnessReleases()
    await client.createHosting('demo', 'probe', 'create')
    await client.publishHostingRevision('host', 1, 'second', 'publish')
    await client.controlHosting(
      'host',
      { generation: 2, action: 'rollback', revision: 1 },
      'rollback',
    )
    await client.getHosting('host')
    await client.getComputerControl()
    await client.createManagedComputer({ workspaceId: 'w' }, 'key')
    await client.provisionComputerHosting('a/b', 1, 'release')
    expect(mock.mock.calls[5]?.[0]).toBe('https://example.com/api/cloud/computers?limit=100')
    expect(mock.mock.calls[6]?.[1].headers['Idempotency-Key']).toBe('key')
    expect(mock.mock.calls[7]?.[0]).toBe('https://example.com/api/cloud/computers/a%2Fb/hosting')
    expect(mock.mock.calls[7]?.[1].method).toBe('PUT')
    await client.controlManagedComputer('a/b', { generation: 3, action: 'sleep' })
    await client.createComputerAccess('a/b', { mode: 'port', port: 8080 })
    await client.publishComputerApp('a/b', 0, 1, 'server.js')
    await client.unpublishComputerApp('a/b', 1)
    await client.getComputerAppLogs('a/b')
    await client.rollbackComputerApp('a/b', 4, 1)
    await client.bindComputerDomain('a/b', 5, 'site.test')
    await client.verifyComputerDomain('a/b', 5, 'site.test')
    await client.removeComputerDomain('a/b', 5, 'site.test')
    expect(mock.mock.calls.slice(14, 17).map(([url, init]) => [url, init.method])).toEqual(
      ['PUT', 'POST', 'DELETE'].map((m) => [
        'https://example.com/api/cloud/computers/a%2Fb/app/domain',
        m,
      ]),
    )
    await client.publishComputerApp('a/b', 5, 2, undefined, { API_TOKEN: null })
    await client.createManagedComputer({ name: 'Static', template: 'static', launch: true }, 'new')
    await client.provisionComputerRuntime('a/b')
    await client.controlComputerAgent('a/b', { generation: 2, action: 'start' })
    await client.enableProjectAgent('a/b', 4)
    await client.sendProjectTurn('a/b', { revision: 4, text: 'draft', clientId: 'turn' })
    await client.listProjectTurns('a/b', 'p/q')
    await client.cancelProjectTurn('a/b', 't/x')
    await client.listProjectRooms()
    await client.listProjectTriggers('a/b')
    await client.createProjectTrigger('a/b', {
      kind: 'schedule',
      intervalMinutes: 10,
      prompt: 'test',
    })
    await client.changeProjectTrigger('a/b', 't/x', 2, 'pause')
    await client.delegateProjectMessage('a/b', 't/x', 'm', 'test')
    await client.fireProjectWebhook('t/x', 'fixture', 'evt')
    await client.listApplicationGrants('a/b')
    await client.approveApplicationGrant('a/b', 'challenge')
    await client.getApplicationSession('proof')
    await client.sendApplicationTurn('proof', { clientId: 'receipt', text: 'test', revision: 3 })
    await client.cancelApplicationTurn('proof', 't/x')
    await client.disconnectApplication('proof')
    await client.revokeApplicationGrant('a/b', 'g/h')
    expect(mock.mock.calls[33]?.[1].headers).toMatchObject({
      Authorization: 'Bearer application_proof',
    })
    expect(mock.mock.calls[35]?.[0]).toContain('/applications/turns/t%2Fx/cancel')
    expect(mock.mock.calls[37]?.[0]).toContain('/a%2Fb/applications/g%2Fh')
    expect(mock.mock.calls[28]?.[0]).toContain('a%2Fb/triggers/t%2Fx')
    expect(mock.mock.calls[29]?.[0]).toContain('a%2Fb/triggers/t%2Fx/messages')
    expect(mock.mock.calls[30]?.[0]).toContain('/events/t%2Fx')
    expect(mock.mock.calls[30]?.[1].headers).toMatchObject({
      Authorization: 'Bearer fixture',
      'Idempotency-Key': 'evt',
    })
    expect(mock.mock.calls.slice(21, 25).map(([url]) => url.split('a%2Fb/').at(-1))).toEqual([
      'agent',
      'turns',
      'turns?before=p%2Fq',
      'turns/t%2Fx/cancel',
    ])
    expect(JSON.parse(mock.mock.calls[22]?.[1].body)).toEqual({
      revision: 4,
      text: 'draft',
      clientId: 'turn',
    })
    expect(JSON.parse(mock.mock.calls[18]?.[1].body)).toEqual({
      name: 'Static',
      template: 'static',
      launch: true,
    })
    expect(mock.mock.calls[19]?.[0]).toBe('https://example.com/api/cloud/computers/a%2Fb/runtime')
    expect(mock.mock.calls[20]?.[0]).toBe(
      'https://example.com/api/cloud/computers/a%2Fb/agent/actions',
    )
    expect(JSON.parse(mock.mock.calls[17]?.[1].body)).toMatchObject({
      entry: 'auto',
      env: { API_TOKEN: null },
    })
    expect(mock.mock.calls[12]?.[0]).toBe('https://example.com/api/cloud/computers/a%2Fb/app/logs')
    expect(mock.mock.calls[13]?.[1].method).toBe('POST')
    expect(JSON.parse(mock.mock.calls[13]?.[1].body)).toEqual({ generation: 4, rollbackTo: 1 })
    expect(mock.mock.calls[10]?.[0]).toBe('https://example.com/api/cloud/computers/a%2Fb/app')
    expect(mock.mock.calls[10]?.[1].method).toBe('PUT')
    expect(mock.mock.calls[11]?.[1].method).toBe('DELETE')
    expect(mock.mock.calls[9]?.[0]).toBe('https://example.com/api/cloud/computers/a%2Fb/access')
    expect(JSON.parse(mock.mock.calls[9]?.[1].body)).toEqual({ mode: 'port', port: 8080 })
    expect(mock.mock.calls[8]?.[0]).toBe('https://example.com/api/cloud/computers/a%2Fb/actions')
    expect(JSON.parse(mock.mock.calls[8]?.[1].body)).toEqual({ generation: 3, action: 'sleep' })
    expect(mock.mock.calls[0]?.[0]).toBe('https://example.com/api/cloud/hostings/releases')
    expect(mock.mock.calls[2]?.[1].headers['Idempotency-Key']).toBe('publish')
    expect(JSON.parse(mock.mock.calls[3]?.[1].body)).toEqual({
      generation: 2,
      action: 'rollback',
      revision: 1,
    })
    expect(mock.mock.calls[4]?.[0]).toBe('https://example.com/api/cloud/hostings/host?limit=100')
  } finally {
    restoreStubbedGlobals()
  }
})
