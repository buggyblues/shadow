import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'

process.env.JWT_SECRET ??= 'oauth-web-callback-test-secret'
const { createAuthHandler } = await import('../src/modules/identity/routes/auth.handler')
const { externalWebPath } = await import(
  '../src/modules/integrations/services/external-oauth.service'
)

describe('web sign-in continuation', () => {
  it('allows only routes inside the web application', () => {
    const fallback = '/app/settings'
    for (const path of [
      undefined,
      '/outside',
      '/app/../other',
      'https://invalid.example/app',
      '//invalid.example/app',
      'shadow://oauth-callback',
    ])
      expect(externalWebPath(path, fallback)).toBe(fallback)
    expect(externalWebPath('/app/servers/one?chat=2#here', fallback)).toBe(
      '/app/servers/one?chat=2#here',
    )
  })

  it('sends browser authorization to the account provider and keeps the return path local', async () => {
    const handleCallback = vi.fn(async () => ({
      mode: 'link',
      provider: 'github',
      redirect: '/app/settings/account',
    }))
    const app = new Hono().route(
      '/api/auth',
      createAuthHandler({
        resolve(name: string) {
          if (name === 'externalOAuthService') return { handleCallback }
          throw Error('Unexpected dependency: ' + name)
        },
      } as never),
    )
    const response = await app.request('/api/auth/oauth/github/callback?state=state&code=code')
    expect(handleCallback).toHaveBeenCalledOnce()
    expect(response.headers.get('location')).toBe(
      '/app/settings/account?oauth=linked&provider=github',
    )
    expect((await app.request('/api/auth/oauth/apple/mobile', { method: 'POST' })).status).toBe(404)
  })
})
