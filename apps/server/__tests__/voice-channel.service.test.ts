import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { VoiceChannelService } from '../src/modules/messaging/services/voice-channel.service'

vi.mock('../src/infrastructure/redis', () => ({
  getRedisClient: vi.fn().mockResolvedValue(null),
}))

describe('VoiceChannelService', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    process.env.REDIS_URL = ''
    process.env.AGORA_APP_ID = 'test-agora-app'
    process.env.AGORA_APP_CERTIFICATE = '0123456789abcdef0123456789abcdef'
  })

  afterEach(() => {
    process.env = { ...originalEnv }
  })

  function createService(channelType: 'text' | 'voice' = 'voice') {
    return new VoiceChannelService({
      channelDao: {} as never,
      userDao: {
        findById: vi.fn().mockResolvedValue({
          id: '11111111-1111-1111-1111-111111111111',
          username: 'voice-user',
          displayName: 'Voice User',
          avatarUrl: null,
          isBot: false,
        }),
      } as never,
      policyService: {
        requireChannelRead: vi.fn().mockResolvedValue({
          channel: {
            id: '22222222-2222-2222-2222-222222222222',
            kind: 'server',
            serverId: '33333333-3333-3333-3333-333333333333',
            type: channelType,
          },
        }),
      } as never,
      logger: { info: vi.fn(), warn: vi.fn() } as never,
    })
  }

  it('issues Agora credentials for a readable voice channel', async () => {
    const service = createService()

    const result = await service.join(
      {
        kind: 'user',
        userId: '11111111-1111-1111-1111-111111111111',
        authMethod: 'jwt',
        scopes: [],
      },
      '22222222-2222-2222-2222-222222222222',
    )

    expect(result.credentials.appId).toBe('test-agora-app')
    expect(result.credentials.token).toMatch(/^006/)
    expect(result.participant.id).toBe('11111111-1111-1111-1111-111111111111:default')
    expect(result.participant.username).toBe('voice-user')
    expect(result.state.participantCount).toBe(1)
  })

  it('issues distinct Agora UIDs while keeping one live participant per user', async () => {
    const service = createService()
    const actor = {
      kind: 'user',
      userId: '11111111-1111-1111-1111-111111111111',
      authMethod: 'jwt',
      scopes: [],
    } as const
    const channelId = '22222222-2222-2222-2222-222222222222'

    const first = await service.join(actor, channelId, { clientId: 'web' })
    const second = await service.join(actor, channelId, { clientId: 'cli' })
    const updated = await service.updateParticipant(
      actor,
      channelId,
      { isMuted: true },
      {
        clientId: 'cli',
      },
    )
    const left = await service.leave(actor, channelId, { clientId: 'cli' })

    expect(first.participant.id).not.toBe(second.participant.id)
    expect(first.credentials.uid).not.toBe(second.credentials.uid)
    expect(second.state.participantCount).toBe(1)
    expect(second.state.participants[0]?.id).toBe(second.participant.id)
    expect(updated.participant.id).toBe(second.participant.id)
    expect(left.left).toBe(true)
    expect(left.state.participantCount).toBe(0)
  })

  it('renews credentials without changing voice presence', async () => {
    const service = createService()
    const actor = {
      kind: 'user',
      userId: '11111111-1111-1111-1111-111111111111',
      authMethod: 'jwt',
      scopes: [],
    } as const
    const channelId = '22222222-2222-2222-2222-222222222222'

    await service.join(actor, channelId, { clientId: 'web' })
    const renewed = await service.renewCredentials(actor, channelId, { clientId: 'web' })

    expect(renewed.credentials.uid).toBeTruthy()
    expect(renewed.state.participantCount).toBe(1)
    expect(renewed.state.participants[0]?.id).toBe('11111111-1111-1111-1111-111111111111:web')
  })

  it('does not create local presence when the configured shared store is unavailable', async () => {
    process.env.REDIS_URL = 'redis://example.test'
    const service = createService()
    await expect(service.join('member', 'room')).rejects.toMatchObject({
      status: 503,
      code: 'VOICE_PRESENCE_UNAVAILABLE',
    })
    process.env.REDIS_URL = ''
    expect((await service.getState('member', 'room')).participantCount).toBe(0)
  })

  it('requires an expired participant to join again before the next heartbeat', async () => {
    const service = createService()
    const entry = await service.join('member', 'room')
    const clock = vi
      .spyOn(Date, 'now')
      .mockReturnValue(Date.parse(entry.participant.updatedAt) + 91_000)
    try {
      await expect(service.heartbeat('member', 'room')).rejects.toMatchObject({ status: 409 })
      expect((await service.getState('member', 'room')).participantCount).toBe(0)
    } finally {
      clock.mockRestore()
    }
  })

  it('rejects non-voice channels', async () => {
    const service = createService('text')

    await expect(
      service.issueCredentials(
        {
          kind: 'user',
          userId: '11111111-1111-1111-1111-111111111111',
          authMethod: 'jwt',
          scopes: [],
        },
        '22222222-2222-2222-2222-222222222222',
      ),
    ).rejects.toMatchObject({ code: 'VOICE_CHANNEL_REQUIRED' })
  })
})
