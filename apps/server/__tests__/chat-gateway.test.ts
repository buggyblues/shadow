import { describe, expect, it, vi } from 'vitest'
import type { AppContainer } from '../src/bootstrap/services'
import { replayBotChannelMemberships } from '../src/modules/messaging/realtime/chat.gateway'

describe('replayBotChannelMemberships', () => {
  it('replays existing channel memberships to a reconnecting Bot socket', async () => {
    const emit = vi.fn()
    const channelMemberDao = {
      listActive: vi.fn().mockResolvedValue([
        { channelId: 'server-channel', serverId: 'server-1' },
        { channelId: 'dm-channel', serverId: null },
      ]),
    }
    const container = {
      resolve: vi.fn((name: string) => {
        if (name === 'channelMemberDao') return channelMemberDao
        throw new Error(`unexpected dependency ${name}`)
      }),
    } as unknown as AppContainer

    await replayBotChannelMemberships({ emit }, container, 'bot-user-1')

    expect(channelMemberDao.listActive).toHaveBeenCalledWith('bot-user-1')
    expect(emit).toHaveBeenCalledWith('channel:member-added', {
      channelId: 'server-channel',
      serverId: 'server-1',
      existing: true,
    })
    expect(emit).toHaveBeenCalledWith('channel:member-added', {
      channelId: 'dm-channel',
      existing: true,
    })
  })
})
