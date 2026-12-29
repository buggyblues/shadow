import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  authenticatedRouterPathFromRedirect,
  currentAppRedirect,
  defaultAuthenticatedRouterPath,
  routerPathFromRedirect,
  webRedirectFromRouterPath,
} from './auth-redirect'

describe('auth redirect helpers', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  beforeEach(() => {
    window.history.replaceState(null, '', '/app/discover')
  })

  it('preserves the current app route for login redirects', () => {
    window.history.replaceState(null, '', '/app/cloud?tab=computers#draft')

    expect(currentAppRedirect()).toBe('/app/cloud?tab=computers#draft')
  })

  it('converts app redirects into router paths after authentication', () => {
    expect(routerPathFromRedirect('/app/cloud?tab=computers#draft')).toBe(
      '/cloud?tab=computers#draft',
    )
    expect(webRedirectFromRouterPath('/cloud?tab=computers#draft')).toBe(
      '/app/cloud?tab=computers#draft',
    )
  })

  it('does not loop authenticated users back to auth routes', () => {
    expect(authenticatedRouterPathFromRedirect('/app/login?redirect=/app/cloud')).toBe('/discover')
    expect(authenticatedRouterPathFromRedirect('/register')).toBe('/discover')
  })

  it('uses Discover as the default authenticated route', () => {
    expect(defaultAuthenticatedRouterPath()).toBe('/discover')
    expect(webRedirectFromRouterPath()).toBe('/app/discover')
    expect(authenticatedRouterPathFromRedirect('/app/login')).toBe('/discover')
  })

  it('accepts same-origin absolute redirects but rejects unsafe targets', () => {
    expect(routerPathFromRedirect(`${window.location.origin}/app/cloud`)).toBe('/cloud')
    expect(routerPathFromRedirect('https://evil.example/app/cloud')).toBe('/discover')
    expect(routerPathFromRedirect('//evil.example/app/cloud')).toBe('/discover')
    expect(routerPathFromRedirect('/app/cloud\nSet-Cookie:bad=1')).toBe('/discover')
    expect(routerPathFromRedirect('/app\\evil.example')).toBe('/discover')
  })
})
