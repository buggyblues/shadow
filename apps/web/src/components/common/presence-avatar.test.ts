import { describe, expect, it } from 'vitest'
import { normalizeBotPresence } from './presence-avatar'

describe('normalizeBotPresence', () => {
  it('treats a running agent as online only when its heartbeat is fresh', () => {
    const nowMs = Date.now()
    const freshHeartbeat = new Date(nowMs - 30_000).toISOString()
    const staleHeartbeat = new Date(nowMs - 120_000).toISOString()

    expect(normalizeBotPresence({ botStatus: 'running', lastHeartbeat: freshHeartbeat })).toBe(
      'online',
    )
    expect(normalizeBotPresence({ botStatus: 'running', lastHeartbeat: staleHeartbeat })).toBe(
      'offline',
    )
    expect(
      normalizeBotPresence({
        botStatus: 'running',
        lastHeartbeat: staleHeartbeat,
        busy: true,
      }),
    ).toBe('busy')
  })

  it('preserves explicit buddy and user presence statuses', () => {
    expect(normalizeBotPresence({ botStatus: 'busy' })).toBe('busy')
    expect(normalizeBotPresence({ botStatus: 'idle' })).toBe('idle')
    expect(normalizeBotPresence({ userStatus: 'online' })).toBe('offline')
  })
})
