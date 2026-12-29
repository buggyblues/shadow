import { describe, expect, it } from 'vitest'
import { spaceDestination } from './space-navigation'

describe('legacy Space links in IM', () => {
  it('opens a channel without losing its parent space', () => {
    expect(spaceDestination('studio', { channel: 'art' })).toEqual({
      to: '/servers/$serverSlug/channels/$channelId',
      params: { serverSlug: 'studio', channelId: 'art' },
    })
  })
  it('opens a Bot conversation directly', () => {
    expect(spaceDestination('studio', { builtin: 'my-buddies', dm: 'bot' })).toEqual({
      to: '/dm/$dmChannelId',
      params: { dmChannelId: 'bot' },
    })
  })
  it('preserves nested app links', () => {
    expect(spaceDestination('studio', { app: 'board', appPath: '/task/42?view=card' })).toEqual({
      to: '/servers/$serverSlug/space-apps/$appKey',
      params: { serverSlug: 'studio', appKey: 'board' },
      search: { appPath: '/task/42?view=card' },
    })
  })
  it.each([
    ['cloud-computers', '/computers'],
    ['shadow-cloud', '/computers'],
    ['my-buddies', '/settings/buddy'],
    ['contacts', '/settings/friends'],
    ['shop', '/servers/$serverSlug/shop'],
    ['workspace', '/servers/$serverSlug/workspace'],
    ['app-store', '/servers/$serverSlug/space-apps'],
    ['wallet', '/settings/wallet'],
    ['unknown', '/servers/$serverSlug'],
  ])('maps %s into the authenticated layout', (builtin, target) => {
    expect(spaceDestination('studio', { builtin }).to).toBe(target)
  })
})
