import { expect, it, vi } from 'vitest'
import {
  configuredProviders,
  digest,
  OAuthClients,
  opaque,
} from '../src/modules/integrations/services/platform-federation'

process.env.JWT_SECRET ??= 'isolated-provider-tests'
const { accountSite } = await import('../src/middleware/platform-account')
const { loginDestination, accountSites } = await import(
  '../src/modules/integrations/routes/platform-federation.handler'
)
const origin = 'https://api.example.test'
const pair = { clientId: 'public', clientSecret: 'private' }
const challenge = { verifier: opaque(), provider: 'google' as const, state: opaque() }
it('publishes only configured providers and requires a complete client', () => {
  expect(configuredProviders({})).toEqual({})
  expect(() => configuredProviders({ GOOGLE_CLIENT_ID: 'public' })).toThrow()
  expect(
    configuredProviders({ GITHUB_CLIENT_ID: 'public', GITHUB_CLIENT_SECRET: 'private' }),
  ).toEqual({ github: pair })
})
it('binds provider, redirect URI, proof key and state without leaking the secret', () => {
  for (const provider of ['google', 'github'] as const) {
    const target = new URL(
      new OAuthClients(origin, { google: pair, github: pair }).authorize({
        ...challenge,
        provider,
      }),
    )
    expect(target.searchParams.get('redirect_uri')).toBe(origin + '/api/auth/callback/' + provider)
    expect(target.searchParams.get('state')).toBe(challenge.state)
    expect(target.searchParams.get('code_challenge')).toBe(digest(challenge.verifier))
    expect(target.searchParams.get('code_challenge_method')).toBe('S256')
    expect(target.href).not.toContain(pair.clientSecret)
    expect(target.href).not.toContain(challenge.verifier)
  }
})
it('rejects unverified Google addresses and GitHub fallback or secondary addresses', async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ access_token: 'example' }))
    .mockResolvedValueOnce(
      Response.json({ sub: '1', email: 'owner@example.test', email_verified: false }),
    )
    .mockResolvedValueOnce(Response.json({ access_token: 'example' }))
    .mockResolvedValueOnce(Response.json({ id: 5, login: 'person', email: 'owner@example.test' }))
    .mockResolvedValueOnce(
      Response.json([{ email: 'secondary@example.test', primary: false, verified: true }]),
    )
  const client = new OAuthClients(origin, { google: pair, github: pair }, send)
  await expect(client.exchange(challenge, 'auth')).rejects.toThrow()
  await expect(client.exchange({ ...challenge, provider: 'github' }, 'auth')).rejects.toThrow()
  for (const [, options] of send.mock.calls) expect(options.redirect).toBe('error')
  expect(send.mock.calls[0]![1].body.get('code_verifier')).toBe(challenge.verifier)
})
it('restricts alias origins, post-login paths and redirect loops', () => {
  const site = accountSite(origin)!
  for (const value of [
    '//other.test',
    'https://other.test',
    '/community/../api/v1/me',
    '/community/sign-in',
    '/community/oauth/complete',
    '/\\evil.test/community/',
    '/studio/x\r\nLocation: a',
  ])
    expect(loginDestination(value, site)).toBe('/community/portfolio')
  expect(loginDestination('/studio/projects/a?ref=team', site)).toBe('/studio/projects/a?ref=team')
  expect(() => accountSites(site, 'http://example.test')).toThrow()
  expect(() => accountSites(site, origin)).toThrow()
})
