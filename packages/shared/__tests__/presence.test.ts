import { describe, expect, it } from 'vitest'
import {
  applyPresenceChangeToRuntime,
  getBotPresenceExpiresAt,
  normalizeBotPresenceStatus,
  normalizeUserStatus,
  resolvePresenceStatus,
} from '../src/types'

describe('presence helpers', () => {
  it('normalizes persisted user status values', () => {
    expect(normalizeUserStatus('online')).toBe('online')
    expect(normalizeUserStatus('idle')).toBe('idle')
    expect(normalizeUserStatus('dnd')).toBe('dnd')
    expect(normalizeUserStatus('offline')).toBe('offline')
    expect(normalizeUserStatus('busy')).toBe('offline')
    expect(normalizeUserStatus(null)).toBe('offline')
  })

  it('supports derived busy status for Bot runtime presence', () => {
    expect(normalizeBotPresenceStatus('online', { busy: true })).toBe('busy')
    expect(normalizeBotPresenceStatus('busy')).toBe('busy')
    expect(normalizeBotPresenceStatus('idle')).toBe('idle')
    expect(normalizeBotPresenceStatus('unknown')).toBe('offline')
  })

  it('resolves Bot runtime status from agent heartbeat freshness', () => {
    const nowMs = Date.parse('2026-06-10T10:00:00.000Z')
    const freshHeartbeat = '2026-06-10T09:59:30.000Z'
    const staleHeartbeat = '2026-06-10T09:57:00.000Z'

    expect(
      resolvePresenceStatus({
        isBot: true,
        botStatus: 'running',
        lastHeartbeat: freshHeartbeat,
        nowMs,
      }),
    ).toBe('online')
    expect(
      resolvePresenceStatus({
        isBot: true,
        botStatus: 'running',
        lastHeartbeat: staleHeartbeat,
        nowMs,
      }),
    ).toBe('offline')
    expect(resolvePresenceStatus({ userStatus: 'dnd', nowMs })).toBe('dnd')
    expect(resolvePresenceStatus({ userStatus: 'online', busy: true, nowMs })).toBe('busy')
  })

  it('does not use stale bot user status as Bot online state', () => {
    expect(
      resolvePresenceStatus({
        isBot: true,
        userStatus: 'online',
        botStatus: 'stopped',
        lastHeartbeat: null,
      }),
    ).toBe('offline')
    expect(
      resolvePresenceStatus({
        isBot: true,
        userStatus: 'online',
        botStatus: 'running',
        lastHeartbeat: null,
      }),
    ).toBe('offline')
    expect(resolvePresenceStatus({ isBot: true, userStatus: 'online' })).toBe('offline')
  })

  it('derives Bot heartbeat expiry timestamps', () => {
    expect(getBotPresenceExpiresAt('2026-06-10T09:59:30.000Z')).toBe('2026-06-10T10:01:00.000Z')
    expect(getBotPresenceExpiresAt(null)).toBeNull()
    expect(getBotPresenceExpiresAt('not-a-date')).toBeNull()
  })

  it('applies presence changes to user and Bot runtime fields', () => {
    expect(
      applyPresenceChangeToRuntime(
        { userStatus: 'offline', isBot: false },
        { userId: 'u1', status: 'online' },
        { observedAt: '2026-06-10T10:00:00.000Z' },
      ),
    ).toEqual({ userStatus: 'online' })

    expect(
      applyPresenceChangeToRuntime(
        { userStatus: 'offline', isBot: true, botStatus: 'running', lastHeartbeat: null },
        { userId: 'b1', status: 'online', botId: 'a1' },
        { observedAt: '2026-06-10T10:00:00.000Z' },
      ),
    ).toEqual({
      userStatus: 'online',
      botStatus: 'running',
      lastHeartbeat: '2026-06-10T10:00:00.000Z',
    })

    expect(
      applyPresenceChangeToRuntime(
        {
          userStatus: 'online',
          isBot: true,
          botStatus: 'running',
          lastHeartbeat: '2026-06-10T10:00:00.000Z',
        },
        { userId: 'b1', status: 'offline', botId: 'a1', botStatus: 'stopped' },
      ),
    ).toEqual({
      userStatus: 'offline',
      botStatus: 'stopped',
      lastHeartbeat: null,
    })

    expect(
      applyPresenceChangeToRuntime(
        { userStatus: 'offline', isBot: true, botStatus: null, lastHeartbeat: null },
        { userId: 'b1', status: 'online' },
        { observedAt: '2026-06-10T10:00:00.000Z' },
      ),
    ).toEqual({
      userStatus: 'online',
      botStatus: null,
      lastHeartbeat: null,
    })
  })
})
