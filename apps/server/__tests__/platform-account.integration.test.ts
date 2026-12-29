import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

process.env.JWT_SECRET ??= 'isolated-account-tests'
const origin = 'https://studio.localhost'
const { accountFixture } = await import('./fixtures/account-site')
let site: Awaited<ReturnType<typeof accountFixture>>
beforeAll(async () => {
  vi.stubEnv('SHADOW_ACCOUNT_ORIGIN', origin)
  site = await accountFixture(origin)
})
afterAll(async () => {
  await site?.close()
  vi.unstubAllEnvs()
})
function call(
  path: string,
  options: {
    body?: object
    cookie?: string
    method?: string
    source?: string
    token?: string
  } = {},
) {
  const { body, cookie, method, source, token } = options
  return site.app.request(origin + '/api/' + path, {
    method: method ?? (body ? 'POST' : 'GET'),
    headers: {
      origin: source ?? origin,
      'Content-Type': 'application/json',
      ...(cookie ? { cookie } : {}),
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
}
const cookieOf = (r: Response) => r.headers.get('set-cookie')!.split(';')[0]!
const input = { name: 'Orchid', email: 'orchid@example.test', password: randomUUID() }
it('shares one first-party account with Studio, the browser and protected cloud services', async () => {
  const create = await call('auth/sign-up/email', { body: input })
  expect(create.status).toBe(200)
  const cookie = cookieOf(create)
  expect(create.headers.get('set-cookie')).toMatch(
    /__Host-shadow-session-token=.*HttpOnly.*Secure.*SameSite=Lax/i,
  )
  const data = (await create.json()) as { user: { id: string } }
  expect(data).toMatchObject({ user: { name: input.name } })
  expect(Object.keys(data)).toEqual(['user'])
  expect(JSON.stringify(data)).not.toMatch(/(accessToken|refreshToken|password|acc_)/)
  const session = await (await call('v1/session', { cookie })).json()
  expect(session).toMatchObject({
    user: { id: data.user.id, name: 'Orchid' },
    emailVerified: false,
  })
  expect(JSON.stringify(session)).not.toContain(input.email)
  expect(await (await call('auth/me', { cookie })).json()).toMatchObject({ id: data.user.id })
  expect((await call('cloud/sandbox-jobs', { cookie, body: {} })).status).toBe(403)
  const patch = { name: 'Orchid Studio', handle: 'orchid', bio: 'Testing' }
  expect(
    await (await call('v1/me', { cookie, body: patch, method: 'PATCH' })).json(),
  ).toMatchObject(patch)
  expect(await (await call('v1/creators/by-handle/orchid')).json()).toMatchObject(patch)
  expect(
    (
      await call('v1/me', {
        cookie,
        body: { name: 'other' },
        method: 'PATCH',
        source: 'https://other.localhost',
      })
    ).status,
  ).toBe(403)
  expect((await call('v1/me', { cookie, token: 'invalid' })).status).toBe(401)
  const r = await call('auth/login', { body: { email: input.email, password: input.password } })
  const other = cookieOf(r)
  const { accessToken, user } = (await r.json()) as { accessToken: string; user: { id: string } }
  expect(user.id).toBe(data.user.id)
  expect(await (await call('v1/session', { cookie: other })).json()).toMatchObject({
    user: { id: user.id, ...patch },
  })
  const list = (await (await call('v1/sessions', { cookie })).json()) as {
    items: Array<{ id: string; current: boolean }>
  }
  expect(list.items).toHaveLength(2)
  const id = list.items.find((i) => !i.current)!.id
  expect((await call('v1/sessions/' + id, { cookie, method: 'DELETE' })).status).toBe(204)
  expect(site.revoked).toContain(id)
  expect(await (await call('v1/session', { cookie: other })).json()).toBeNull()
  expect((await call('auth/me', { token: accessToken })).status).toBe(401)
  expect((await call('v1/me', { cookie })).status).toBe(200)
  expect((await call('auth/sign-out', { cookie, body: {} })).status).toBe(200)
  expect(await (await call('v1/session', { cookie })).json()).toBeNull()
  const [{ count }] = await site.client`select count(*)::int as count from users`
  expect(count).toBe(1)
}, 15000)
it('does not allow cross-account revocation, collisions, stale cookies or session confusion', async () => {
  const creds = { email: input.email, password: input.password }
  expect(
    (await call('auth/sign-in/email', { source: 'https://other.localhost', body: creds })).status,
  ).toBe(403)
  expect(
    (await call('auth/sign-in/email', { body: { ...creds, password: 'invalid' } })).status,
  ).toBe(401)
  const self = cookieOf(await call('auth/sign-in/email', { body: creds }))
  const other = cookieOf(
    await call('auth/sign-up/email', { body: { ...input, email: 'other@example.test' } }),
  )
  expect((await call('v1/me', { cookie: self + '; ' + other })).status).toBe(401)
  expect((await call('auth/sign-out', { body: {}, cookie: self, token: 'invalid' })).status).toBe(
    401,
  )
  expect(
    (await call('v1/me', { cookie: self, method: 'PATCH', body: { role: 'admin' } })).status,
  ).toBe(400)
  expect(
    (
      await call('v1/me', {
        cookie: self,
        method: 'PATCH',
        body: { avatarUrl: '/api/v1/media/media-' + randomUUID() + '/thumbnail' },
      })
    ).status,
  ).toBe(400)
  const list = (await (await call('v1/sessions', { cookie: self })).json()) as {
    items: { id: string }[]
  }
  expect(
    (await call('v1/sessions/' + list.items[0]!.id, { cookie: other, method: 'DELETE' })).status,
  ).toBe(404)
  expect(
    (
      await call('v1/me', {
        cookie: other,
        body: { handle: 'orchid', name: 'taken' },
        method: 'PATCH',
      })
    ).status,
  ).toBe(409)
  expect(await (await call('v1/me', { cookie: other })).json()).toMatchObject({ name: input.name })
  await site.client`update account_browser_sessions set expires_at=now()-interval '1 second'`
  expect((await call('v1/me', { cookie: self })).status).toBe(401)
  expect((await call('v1/me', { cookie: other })).status).toBe(401)
}, 15000)
