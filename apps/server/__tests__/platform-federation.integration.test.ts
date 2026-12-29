import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import {
  OAuthClients,
  type Provider,
} from '../src/modules/integrations/services/platform-federation'

process.env.JWT_SECRET ??= 'isolated-provider-tests'
const { createFederationHandler, accountSites } = await import(
  '../src/modules/integrations/routes/platform-federation.handler'
)
const { accountFixture } = await import('./fixtures/account-site')
const origin = 'https://api.example.test',
  other = 'https://community.example.test',
  studio = 'https://studio.example.test'
let site: Awaited<ReturnType<typeof accountFixture>>
let now = Date.now()
const pair = { clientId: 'public', clientSecret: 'private' }
const apps = [new Hono(), new Hono()]
let requestIndex = 0
let identity = 'one@example.test'
let exchanges = 0
let clientIp = 40
beforeEach(() => {
  clientIp++
})
const clients = new OAuthClients(origin, { google: pair, github: pair }, async (url) => {
  const path = new URL(String(url))
  if (path.pathname.endsWith('/token') || path.pathname.endsWith('/access_token')) {
    exchanges++
    return Response.json({ access_token: 'identity-token' })
  }
  if (path.pathname.endsWith('/userinfo'))
    return Response.json({ sub: identity, email: identity, name: 'Mila', email_verified: true })
  if (path.pathname === '/user') return Response.json({ id: 72094, login: 'mila' })
  if (path.pathname === '/user/emails')
    return Response.json([{ email: identity, verified: true, primary: true }])
  throw Error('Unexpected network request')
})
beforeAll(async () => {
  site = await accountFixture(origin)
  for (const app of apps)
    app.route(
      '/api/auth',
      createFederationHandler(
        site.db,
        site.site,
        site.auth.provision,
        accountSites(site.site, other + ',' + studio),
        clients,
        () => now,
      ),
    )
})
afterAll(async () => {
  await site?.close()
})
function request(
  path: string,
  options: { cookie?: string; body?: object; host?: string; source?: string; method?: string } = {},
) {
  const { cookie, body, host = origin, source = host, method } = options
  return apps[requestIndex++ % apps.length]!.request(host + '/api/auth/' + path, {
    method: method ?? (body ? 'POST' : 'GET'),
    headers: {
      host: new URL(host).host,
      origin: source,
      'Content-Type': 'application/json',
      cookie: cookie ?? '',
      'Access-Control-Request-Method': 'POST',
      'x-real-ip': '127.0.2.' + clientIp,
    },
    body: body ? JSON.stringify(body) : undefined,
  })
}
function cookie(r: Response, name: string) {
  const value = r.headers.getSetCookie().find((v) => v.startsWith('__Host-' + name + '='))
  expect(value).toMatch(/HttpOnly.*Secure.*SameSite=Lax/i)
  expect(value).not.toMatch(/Domain=/i)
  return value!.split(';')[0]!
}
async function start(provider: Provider, desktop = false, account = '', host = origin) {
  const r = await request('federation/start', {
    host,
    cookie: account,
    body: { provider, desktop, link: !!account, returnTo: '/studio/projects/p' },
  })
  expect(r.status).toBe(200)
  const intent = cookie(r, 'ninoid-intent')
  const launch = new URL((await r.json()).url)
  expect(launch.origin).toBe(origin)
  const path = launch.pathname.slice('/api/auth/'.length)
  const go = await request(path)
  expect(go.status).toBe(303)
  const authorize = new URL(go.headers.get('location')!)
  const browser = cookie(go, 'ninoid-provider')
  const state = authorize.searchParams.get('state')
  const callback = 'callback/' + provider + '?code=synthetic&state=' + state
  const complete = async () => request(callback, { cookie: browser })
  return { intent: intent + (account ? '; ' + account : ''), browser, callback, complete, path }
}
function finish(flow: { intent: string }, proof: string, host = origin) {
  return request('federation/finish', { host, cookie: flow.intent, body: { proof } })
}
const proof = (r: Response) => new URL(r.headers.get('location')!).hash.slice(1)
it('shares one-time browser and relay flows across account processes, consumes state and challenges once, issues a real revocable shared session', async () => {
  const flow = await start('google')
  const before = exchanges
  for (const [path, header] of [
    [flow.callback, ''],
    [flow.callback + 'wrong', flow.browser],
    [flow.callback.replace('google', 'github'), flow.browser],
  ] as const) {
    const r = await request(path, { cookie: header })
    expect(r.headers.get('location')).toBe('/community/oauth/error')
  }
  expect(exchanges).toBe(before)
  const complete = await flow.complete()
  expect(complete.headers.get('location')).not.toMatch(/acc_|identity-token|synthetic/)
  expect((await flow.complete()).headers.get('location')).toBe('/community/oauth/error')
  expect(exchanges).toBe(before + 1)
  expect((await finish({ intent: '' }, proof(complete))).status).toBe(400)
  const results = await Promise.all([finish(flow, proof(complete)), finish(flow, proof(complete))])
  expect(results.map((r) => r.status).sort()).toEqual([200, 400])
  const success = results.find((r) => r.status === 200)!
  expect(await success.json()).toEqual({ linked: false, returnTo: '/studio/projects/p' })
  const header = cookie(success, 'shadow-session-token')
  const account = await site.app.request(origin + '/api/v1/session', {
    headers: { cookie: header, origin },
  })
  expect(await account.json()).toMatchObject({ user: { name: 'Mila' } })
  const methods = await request('methods', { cookie: header })
  expect(await methods.json()).toEqual({
    issuer: origin,
    providers: ['google', 'github'],
    linked: ['google'],
  })
  const preflight = await request('relay', { method: 'OPTIONS', source: other })
  expect(preflight.status).toBe(204)
  expect(preflight.headers.get('access-control-allow-origin')).toBe(other)
  expect(
    (await request('relay', { cookie: header, body: {}, source: 'https://attacker.example.test' }))
      .status,
  ).toBe(403)
  const issue = await request('relay', { cookie: header, source: other, body: {} })
  const { code } = await issue.json()
  expect(code).not.toMatch(/^acc_/)
  expect((await request('relay', { host: studio, body: { code } })).status).toBe(400)
  const receive = await request('relay', { host: other, body: { code } })
  expect(receive.status).toBe(200)
  expect(cookie(receive, 'shadow-session-token')).toBe(header)
  expect((await request('relay', { host: other, body: { code } })).status).toBe(400)
  const reverse = await request('relay', { host: other, cookie: header, body: {} })
  const back = await reverse.json()
  await site.app.request(origin + '/api/auth/sign-out', {
    method: 'POST',
    headers: { cookie: header, origin },
  })
  expect((await request('relay', { source: other, body: back })).status).toBe(400)
})
it('requires possession of the desktop intent and an expiring browser code', async () => {
  identity = 'desktop@example.test'
  const flow = await start('github', true)
  expect((await flow.complete()).headers.get('location')).toBe('/community/oauth/device')
  expect((await request('federation/device')).status).toBe(400)
  const result = await request('federation/device', { cookie: flow.browser })
  const { code } = await result.json()
  expect(code).toMatch(/^[0-9]{8}$/)
  expect((await finish({ intent: '' }, code)).status).toBe(400)
  expect((await finish(flow, code)).status).toBe(200)
  expect((await finish(flow, code)).status).toBe(400)
  const expired = await start('github', true)
  await expired.complete()
  now += 121000
  expect((await request('federation/device', { cookie: expired.browser })).status).toBe(400)
})
it('requires explicit authenticated linking even if a verified third-party email matches', async () => {
  identity = randomUUID() + '@example.test'
  const created = await site.app.request(origin + '/api/auth/sign-up/email', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ email: identity, name: 'Priya', password: randomUUID() }),
  })
  const original = cookie(created, 'shadow-session-token')
  const { user } = await created.json()
  const login = await start('google')
  expect((await finish(login, proof(await login.complete()))).status).toBe(409)
  const link = await start('google', false, original)
  const result = await finish(link, proof(await link.complete()))
  expect(await result.json()).toMatchObject({ linked: true })
  const again = await start('google', false, '', other)
  const verified = await finish(again, proof(await again.complete()), other)
  expect(verified.status).toBe(200)
  const session = await site.app.request(origin + '/api/v1/session', {
    headers: { origin, cookie: cookie(verified, 'shadow-session-token') },
  })
  expect(await session.json()).toMatchObject({ user: { id: user.id } })
})
