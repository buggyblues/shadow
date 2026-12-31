import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../src/bootstrap/application'
import { db } from '../src/db'
import { users } from '../src/db/schema'
import { personalTokenAllows } from '../src/modules/identity/personal-tokens'
import { businessFixture } from './fixtures/business'

describe('Personal token policy', () => {
  it.each([
    ['servers:read', 'GET', '/api/orders', false],
    ['commerce:write', 'POST', '/api/shops/:shopId/orders', false],
    ['commerce:write', 'POST', '/api/orders/:orderId/complete', false],
    ['commerce:write', 'POST', '/api/orders/:orderId/cancel', false],
    ['economy:orders:write', 'POST', '/api/shops/:shopId/orders', true],
    ['economy:orders:write', 'POST', '/api/orders/:orderId/complete', true],
    ['economy:orders:write', 'POST', '/api/orders/:orderId/cancel', true],
    ['economy:orders:write', 'PUT', '/api/shops/:shopId/orders/:orderId/status', false],
    ['servers:write', 'POST', '/api/servers/:serverId/space-apps', false],
    ['workspaces:read', 'GET', '/api/servers/:serverId/workspace/tree', true],
    ['servers:read', 'GET', '/api/servers/:serverId/workspace/tree', false],
    ['channels:read', 'GET', '/api/channels/:id/messages', false],
    ['messages:write', 'POST', '/api/channels/:id/messages', true],
    ['messages:write', 'POST', '/api/messages/:id/commerce-cards/:cardId/purchase', false],
    ['commerce:write', 'POST', '/api/shops/:shopId/products/:id/purchase', false],
    ['economy:orders:write', 'POST', '/api/shops/:shopId/products/:id/purchase', true],
    ['commerce:read', 'GET', '/api/shops/:shopId/products', true],
    ['economy:assets:write', 'POST', '/api/economy/assets/:id/consume', true],
    ['admin:*', 'GET', '/api/admin/stats', true],
    ['admin:*', 'POST', '/api/friends/request', false],
    ['*', 'POST', '/api/tokens', false],
    ['*', 'PUT', '/api/auth/password', false],
    ['*', 'POST', '/api/bots/:id/token', false],
    ['unknown:write', 'DELETE', '/api/unknown', false],
  ] as const)('%s %s %s', (scope, method, path, expected) => {
    expect(personalTokenAllows([scope], method, path)).toBe(expected)
  })
})

describe.runIf(process.env.DATABASE_URL)('Delegation on the full API', () => {
  const { container, account } = businessFixture()
  const app = createApp(container)
  let userId: string, owner: string
  beforeAll(async () => {
    userId = (await account()).id
    owner = (
      await container
        .resolve('accountCredentials')
        .createSessionTokens((await container.resolve('userDao').findById(userId))!)
    ).accessToken
  })
  afterAll(async () => {
    if (userId) await db.delete(users).where(eq(users.id, userId))
  })
  const request = (token: string, path: string, method = 'GET', body?: unknown) =>
    app.request('/api/' + path, {
      method,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    })
  async function issue(scope: string) {
    const response = await request(owner, 'tokens', 'POST', { name: 'integration', scope })
    expect(response.status).toBe(201)
    return (await response.json()) as { token: string; id: string }
  }
  it('limits default grants, supports explicit additions and rechecks revocation', async () => {
    const grant = await issue('user:read')
    const me = await request(grant.token, 'auth/me')
    expect(me.status).toBe(200)
    const profile = await me.json()
    expect(profile.id).toBe(userId)
    expect(profile).not.toHaveProperty('email')
    expect(profile).not.toHaveProperty('membership')
    for (const path of [
      'wallet',
      'wallet/transactions',
      'auth/menu-summary',
      'auth/sessions',
      'friends',
      'membership/me',
      'admin/stats',
    ]) {
      expect((await request(grant.token, path)).status, path).toBe(403)
    }
    const additional = await issue('user:read,user:email friends:read economy:wallet:read')
    expect((await (await request(additional.token, 'auth/me')).json()).email).toContain('@')
    expect((await request(additional.token, 'friends')).status).toBe(200)
    expect((await request(additional.token, 'wallet')).status).toBe(200)
    expect((await request(additional.token, 'friends/request', 'POST', {})).status).toBe(403)
    expect((await request(owner, 'tokens/' + additional.id, 'DELETE')).ok).toBe(true)
    expect((await request(additional.token, 'wallet')).status).toBe(401)
  })
  it('prevents token chaining and privilege escalation even for wildcard grants', async () => {
    for (const scope of ['user:write', '*', 'admin:*']) {
      const { token } = await issue(scope)
      expect(
        (await request(token, 'tokens', 'POST', { name: 'unexpected', scope: '*' })).status,
      ).toBe(403)
      expect((await request(token, 'admin/stats')).status).toBe(403)
    }
    await expect(
      container
        .resolve('apiTokenUseCase')
        .createToken({ kind: 'bot', userId, scopes: ['*'] }, { name: 'agent', scope: '*' }),
    ).rejects.toMatchObject({ status: 403 })
  })
})
