import {
  voiceJoinSchema,
  voiceParticipantSelectorSchema,
  voiceStatePatchSchema,
} from '../validation/voice.schema'
import type { AppContainer } from '../../../bootstrap/services'
import type { Hono } from 'hono'

export function registerChannelVoice(channelHandler: Hono, container: AppContainer) {
  // GET /api/channels/:id/voice/state — current voice presence for a voice channel.
  channelHandler.get('/channels/:id/voice/state', async (c) => {
    const id = c.req.param('id')
    const state = await container.resolve('voiceChannelService').getState(c.get('actor'), id)
    return c.json(state)
  })

  // POST /api/channels/:id/voice/join — issue Agora credentials and mark actor connected.
  channelHandler.post('/channels/:id/voice/join', async (c) => {
    const id = c.req.param('id')
    const body = await c.req.json().catch(() => ({}))
    const input = voiceJoinSchema.parse(body)
    const result = await container.resolve('voiceChannelService').join(c.get('actor'), id, input)
    try {
      container
        .resolve('io')
        .to([`voice:${id}`, `channel:${id}`])
        .emit(result.joined ? 'voice:participant-joined' : 'voice:participant-updated', {
          channelId: id,
          participant: result.participant,
          state: result.state,
        })
    } catch {
      /* non-critical */
    }
    return c.json(result)
  })

  // POST /api/channels/:id/voice/renew — issue fresh Agora credentials for a live client.
  channelHandler.post('/channels/:id/voice/renew', async (c) => {
    const id = c.req.param('id')
    const body = await c.req.json().catch(() => ({}))
    const input = voiceParticipantSelectorSchema.parse(body)
    const result = await container
      .resolve('voiceChannelService')
      .renewCredentials(c.get('actor'), id, input)
    return c.json(result)
  })

  // POST /api/channels/:id/voice/leave — leave Agora voice state.
  channelHandler.post('/channels/:id/voice/leave', async (c) => {
    const id = c.req.param('id')
    const body = await c.req.json().catch(() => ({}))
    const input = voiceParticipantSelectorSchema.parse(body)
    const result = await container.resolve('voiceChannelService').leave(c.get('actor'), id, input)
    try {
      if (result.left) {
        container
          .resolve('io')
          .to([`voice:${id}`, `channel:${id}`])
          .emit('voice:participant-left', {
            channelId: id,
            participant: result.participant,
            state: result.state,
          })
      }
    } catch {
      /* non-critical */
    }
    return c.json(result)
  })

  // PATCH /api/channels/:id/voice/state — mute/deafen/speaking/screen-share state.
  channelHandler.patch('/channels/:id/voice/state', async (c) => {
    const id = c.req.param('id')
    const input = voiceStatePatchSchema.parse(await c.req.json())
    const result = await container.resolve('voiceChannelService').updateParticipant(
      c.get('actor'),
      id,
      {
        isMuted: input.muted,
        isDeafened: input.deafened,
        isSpeaking: input.speaking,
        isScreenSharing: input.screenSharing,
      },
      { clientId: input.clientId },
    )
    try {
      container
        .resolve('io')
        .to([`voice:${id}`, `channel:${id}`])
        .emit('voice:participant-updated', {
          channelId: id,
          participant: result.participant,
          state: result.state,
        })
    } catch {
      /* non-critical */
    }
    return c.json(result)
  })
}
