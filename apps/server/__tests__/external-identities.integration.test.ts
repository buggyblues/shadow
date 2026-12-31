import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { serve } from '@hono/node-server'
import { ShadowClient } from '@shadowob/sdk'
import { asValue } from 'awilix'
import { eq, inArray } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/bootstrap/application'
import { createAppContainer } from '../src/bootstrap/services'
import { db } from '../src/db'
import { users, accountSignInChallenges } from '../src/db/schema'
import { resolveExternalAccount } from '../src/modules/integrations/services/platform-federation'
import { SignInChallenges } from '../src/modules/integrations/services/signin-challenges'

describe.runIf(process.env.DATABASE_URL)('External sign-in over HTTP', () => {
  const email = randomUUID() + '@example.test'
  const subject = randomUUID()
  const container = createAppContainer(db)
  const keys = { GOOGLE_CLIENT_ID: 'audit-client', GOOGLE_CLIENT_SECRET: 'client-secret' }
  let exchanges = 0
  let http: ReturnType<typeof serve>, origin: string, id: string, client: ShadowClient
  const provider = {
    async fetch(raw: string, init?: RequestInit) {
      const url = new URL(raw)
      if (url.pathname === '/tokeninfo')
        return Response.json({
          sub: subject,
          email: email.toUpperCase(),
          aud: keys.GOOGLE_CLIENT_ID,
          email_verified: 'true',
        })
      if (url.pathname === '/token') {
        expect((init?.body as URLSearchParams).get('code_verifier')).toHaveLength(43)
        expect((init?.body as URLSearchParams).get('redirect_uri')).toBe(
          origin + '/api/auth/oauth/google/callback',
        )
        exchanges++
        return Response.json({ access_token: 'synthetic' })
      }
      if (url.pathname === '/v1/userinfo')
        return Response.json({ sub: subject, email, email_verified: true, name: 'Identity' })
      throw Error('unexpected provider request')
    },
  }
  const seed = { email, password: randomUUID() }
  beforeAll(async () => {
    for (const [name, value] of Object.entries(keys)) vi.stubEnv(name, value)
    container.register({ safeHttpClient: asValue(provider as never) })
    let handler: ReturnType<typeof createApp>
    http = serve({ hostname: '127.0.0.1', port: 0, fetch: (req) => handler.fetch(req) })
    await once(http, 'listening')
    const address = http.address()
    if (!address || typeof address === 'string') throw Error('missing listener')
    origin = 'http://127.0.0.1:' + address.port
    vi.stubEnv('OAUTH_BASE_URL', origin)
    handler = createApp(container)
    const user = await container.resolve('accountCredentials').registerUser(seed)
    id = user.id
    const { accessToken } = await container.resolve('accountCredentials').createSessionTokens(user)
    client = new ShadowClient(origin, accessToken)
  })
  afterAll(async () => {
    http?.close()
    vi.unstubAllEnvs()
    if (id) await db.delete(users).where(eq(users.id, id))
    if (origin)
      await db
        .delete(accountSignInChallenges)
        .where(
          inArray(accountSignInChallenges.purpose, [
            'browser:' + origin,
            'link:' + origin,
            'relay:' + origin,
          ]),
        )
  })
  const google = () =>
    fetch(origin + '/api/auth/google/id-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential: 'fixture' }),
    })
  async function begin(owner: ShadowClient) {
    const { url } = await owner.createOAuthConnectUrl('google', '/app/settings/account')
    const start = await fetch(url, { redirect: 'manual' })
    expect(start.status).toBe(302)
    expect((await fetch(url, { redirect: 'manual' })).status).toBe(400)
    const auth = new URL(start.headers.get('location')!)
    expect(auth.searchParams.get('code_challenge_method')).toBe('S256')
    const cookie = start.headers.get('set-cookie')!.split(';')[0]!
    const callback =
      auth.searchParams.get('redirect_uri') +
      '?code=fixture&state=' +
      auth.searchParams.get('state')
    return (header = cookie) =>
      fetch(callback, { redirect: 'manual', headers: { cookie: header } }).then((r) =>
        r.headers.get('location'),
      )
  }
  it('lists accounts before the provider wildcard and never grants login on matching email', async () => {
    expect(await client.listOAuthAccounts()).toEqual([])
    const response = await google()
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'ACCOUNT_LINK_REQUIRED' })
    expect(await client.listOAuthAccounts()).toEqual([])
  })
  it('checks the browser and links exactly once, sharing the subject with first-party and ID-token login', async () => {
    const redeem = await begin(client)
    expect(await redeem('')).toBe('/app/login?error=oauth_failed')
    expect(exchanges).toBe(0)
    const replies = await Promise.all([redeem(), redeem()])
    expect(replies.sort()).toEqual([
      '/app/login?error=oauth_failed',
      '/app/settings/account?oauth=linked&provider=google',
    ])
    expect(exchanges).toBe(1)
    const links = await client.listOAuthAccounts()
    expect(links).toMatchObject([{ provider: 'google', providerEmail: email }])
    const signIn = await google()
    expect(signIn.status).toBe(200)
    const result = await signIn.json()
    expect(result.user.id).toBe(id)
    expect(
      (
        await resolveExternalAccount(db, {
          provider: 'google',
          subject,
          email: 'new@example.test',
          name: 'not identity',
        })
      ).id,
    ).toBe(id)
    const peer = new ShadowClient(origin, result.accessToken)
    const current = (await peer.listAuthSessions()).find((s) => s.current)!
    expect(await client.unlinkOAuthAccount(links[0]!.id)).toEqual({ success: true, ok: true })
    const again = await begin(peer)
    expect(await client.revokeAuthSession(current.id)).toMatchObject({ ok: true })
    expect(await again()).toBe('/app/login?error=oauth_failed')
    expect(await client.listOAuthAccounts()).toEqual([])
    expect((await google()).status).toBe(409)
  })
  it('keeps relay cookies sealed, rejects cross-site reuse and expires without a running scheduler', async () => {
    let now = Date.now()
    const store = new SignInChallenges<{ expires: number; cookie: string }>(
      db,
      'relay',
      origin,
      () => now,
    )
    const id = 'z'.repeat(43)
    const cookie = randomUUID()
    expect(await store.issue(id, { expires: now + 1000, cookie })).toBe(true)
    const rows = await db
      .select()
      .from(accountSignInChallenges)
      .where(eq(accountSignInChallenges.purpose, 'relay:' + origin))
    expect(JSON.stringify(rows)).not.toContain(cookie)
    expect(JSON.stringify(rows)).not.toContain(id)
    expect((await store.read(id))?.cookie).toBe(cookie)
    expect(await new SignInChallenges(db, 'relay', origin + '/other').read(id)).toBeUndefined()
    now += 1000
    expect(await store.take(id, () => true)).toBeUndefined()
  })
})
