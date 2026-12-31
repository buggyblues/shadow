import { readFileSync } from 'node:fs'
import type { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/bootstrap/application'
import { lifecycle } from '../src/bootstrap/lifecycle'
import { cloudRoutes, handlerFor } from '../src/bootstrap/routes'
import { createAdminHandler } from '../src/modules/admin/routes/admin.handler'
import { createShopHandler } from '../src/modules/commerce/routes/shop.handler'
import { createChannelHandler } from '../src/modules/messaging/routes/channel.handler'
import { createMessageHandler } from '../src/modules/messaging/routes/message.handler'
import { businessFixture, origin } from './fixtures/business'

const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8')
const normalize = (key: string) => key.replace(/:[\w]+/g, ':').replace(/\/$/, '')
const operations = (app: Hono) => [
  ...new Set(app.routes.filter((r) => r.method !== 'ALL').map((r) => r.method + ' ' + r.path)),
]
describe('cloud deployment contract', () => {
  afterEach(() => vi.unstubAllEnvs())
  it('keeps policies first and excludes retired routes in both deployments', () => {
    vi.stubEnv('SHADOW_ACCOUNT_ORIGIN', origin)
    const { app, container } = businessFixture()
    for (const create of [
      createShopHandler,
      createAdminHandler,
      createChannelHandler,
      createMessageHandler,
    ]) {
      expect(create(container).routes[0]?.method).toBe('ALL')
    }
    for (const deployment of [app, createApp(container)]) {
      const ops = operations(deployment)
      const registered = new Set(ops.map(normalize))
      for (const old of [
        'GET /api/agents',
        'GET /api/v1/business/agents',
        'POST /api/bots/:id/start',
        'POST /api/bots/:id/stop',
        'GET /api/channels/:id/voice-policy',
        'PUT /api/channels/:channelId/agents/:agentId/policy',
        'GET /api/shops/:shopId/catalog',
        'GET /api/servers/:serverId/shop/products',
        'POST /api/servers/:serverId/shop/orders',
        'POST /api/admin/wallet/grant',
        'POST /api/v1/business/entitlements/:entitlementId/force-majeure-requests',
        'POST /api/entitlements/:entitlementId/force-majeure-requests',
        'GET /api/marketplace/listings/:listingId/estimate',
        'PUT /api/marketplace/listings/:listingId/toggle',
        'POST /api/marketplace/contracts/:contractId/violate',
        'GET /api/media/:id',
        'POST /api/auth/disconnect',
        'DELETE /api/admin/users/:id',
        'GET /api/admin/channels',
        'GET /api/admin/password-logs/count',
        'GET /api/public/marketplace',
        'GET /:bucket/uploads/:filename',
        'GET /api/v1/project-services/:key/messages',
        'POST /api/v1/project-services/:key/messages',
        'PUT /api/v1/project-services/:key/read',
      ])
        expect(registered.has(normalize(old)), old).toBe(false)
      expect(ops.some((op) => op.includes('/api/media/avatar/'))).toBe(false)
      expect(ops).toContain('GET /api/avatars/:id')
      expect(ops).toContain('POST /api/v1/business/account/avatar')
      expect(ops).toContain('POST /api/v1/business/admin/wallet/adjustments')
      for (const method of ['GET', 'POST']) {
        expect(ops).toContain(
          `${method} /api/v1/business/entitlements/:entitlementId/refund-requests`,
        )
        expect(ops).toContain(
          `${method} /api/v1/project-services/:key/channels/:channelId/messages`,
        )
      }
      expect(ops).toContain('PUT /api/v1/project-services/:key/channels/:channelId/read')
    }
  })
  it('mounts identical opt-in operations on both deployments with no private fallthrough', () => {
    vi.stubEnv('SHADOW_ACCOUNT_ORIGIN', origin)
    const { app, container } = businessFixture()
    const full = createApp(container)
    const business = (app: Hono) =>
      operations(app)
        .filter((op) => op.includes(' /api/v1/business/'))
        .sort()
    expect(business(app)).toEqual(business(full))
    const expected = cloudRoutes.flatMap((route) =>
      !route.account
        ? []
        : route.account.operations.map((key) => {
            const [method, path] = key.split(' ')
            return (
              method +
              ' /api/v1/business' +
              [route.account!.path, path].filter((p) => p !== '/').join('')
            )
          }),
    )
    expect(business(app)).toEqual(expected.sort())
    expect(new Set(expected).size).toBe(expected.length)
    expect(
      operations(app).some((op) =>
        / (?:\/api\/(?:admin|cloud\/(?:studio|events)|v1\/studio)|\/internal)\//.test(op),
      ),
    ).toBe(false)
    for (const h of [app, full]) {
      expect(operations(h)).toContain('POST /api/v1/webhooks/stripe')
      expect(operations(h)).not.toContain('POST /api/v1/business/wallet/topup')
      expect(operations(h)).not.toContain('POST /api/v1/business/admin/wallet/grant')
    }
    for (const file of ['../../cloud/Caddyfile', '../../cloud/deploy/Caddyfile']) {
      const gateway = read(file)
      for (const path of [
        '/api/oauth/*',
        '/api/avatars/*',
        '/api/v1/business/*',
        '/api/v1/webhooks/stripe',
        '/api/v1/project-services/*',
        '/api/v1/notification-center/*',
      ])
        expect(gateway).toContain(path)
      expect(gateway).not.toContain('/api/admin/*')
    }
  })
  it('keeps documented Bot and commerce requests on the correct deployment', () => {
    vi.stubEnv('SHADOW_ACCOUNT_ORIGIN', origin)
    const { app, container } = businessFixture()
    const account = new Set(operations(app).map(normalize))
    const full = new Set(operations(createApp(container)).map(normalize))
    const check = (file: string, prefix: '/api' | '/api/v1/business') => {
      const examples = [
        ...read('../../../' + file).matchAll(/\b(GET|PUT|POST|DELETE|PATCH) (\/[\w/:-]+)/g),
      ]
      expect(examples.length, file).toBeGreaterThan(0)
      for (const [, method, path = ''] of examples) {
        const route = path.startsWith('/api/') ? path : prefix + path
        const registered = route.startsWith('/api/v1/business/') ? account : full
        const operation = method + ' ' + route
        expect(registered.has(normalize(operation)), file + ' – ' + operation).toBe(true)
      }
    }
    for (const name of [
      'bot-access-policy',
      'merchant',
      'community-transfers',
      'payment-operations',
      'rentals',
    ])
      check(`docs/api/${name}.md`, '/api/v1/business')
    for (const language of ['en', 'zh']) {
      for (const name of ['bots', 'channels', 'spaces', 'shop', 'recharge', 'discover'])
        check(`website/docs/${language}/platform/${name}.md`, '/api')
    }
  })
  it('keeps singleton services local to a deployment', () => {
    const first = businessFixture().container
    const second = businessFixture().container
    expect(first.resolve('ledgerService') === second.resolve('ledgerService')).toBe(false)
    const both = cloudRoutes.find((r) => r.path && r.account)!
    expect(handlerFor(first, both) === handlerFor(first, both)).toBe(true)
    expect(handlerFor(first, both) === handlerFor(second, both)).toBe(false)
    expect(first.resolve('ledgerService') === first.resolve('ledgerService')).toBe(true)
    for (const key of Object.keys(first.registrations))
      expect(first.resolve(key) !== undefined, key).toBe(true)
  })
  it('drains dependencies once even if one shutdown step fails', async () => {
    const calls: string[] = []
    const close = lifecycle([
      async () => {
        calls.push('workers')
        throw Error('worker')
      },
      async () => {
        calls.push('db')
      },
    ])
    const result = await Promise.allSettled([close(), close()])
    expect(result.map((r) => r.status)).toEqual(['rejected', 'rejected'])
    expect(calls).toEqual(['workers', 'db'])
  })
})
