import { randomUUID } from 'node:crypto'
import { eq, inArray } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import contract from '../../../packages/contracts/account-business.v1.json' with { type: 'json' }
import { db } from '../src/db'
import { users } from '../src/db/schema'
import { businessFixture, origin } from './fixtures/business'

const operations = contract.operations
const describeOp = (op: (typeof operations)[number]) => op.method + ' ' + op.path

describe.runIf(process.env.DATABASE_URL)('Generated business API boundary', () => {
  const { app, call, account } = businessFixture()
  let person: Awaited<ReturnType<typeof account>>, operator: typeof person
  const path = (op: (typeof operations)[number], value = randomUUID() as string) =>
    op.path.replace(/:\w+/g, value)
  beforeAll(async () => {
    vi.stubEnv('SHADOWOB_DISABLE_RATE_LIMITS', '1')
    ;[person, operator] = await Promise.all([account(), account()])
    await db.update(users).set({ isAdmin: true }).where(eq(users.id, operator.id))
  })
  afterAll(async () => {
    vi.unstubAllEnvs()
    if (operator) await db.delete(users).where(inArray(users.id, [person.id, operator.id]))
  })

  it('requires first-party credentials for every published operation and never combines bearer authority with the browser cookie', async () => {
    expect(new Set(operations.map(describeOp)).size).toBe(operations.length)
    for (const op of operations) {
      const target = path(op)
      const body = op.method === 'GET' ? undefined : {}
      const anonymous = await call('', target, op.method, body)
      expect(anonymous.status, describeOp(op)).toBe(401)
      const mixed = await person.request(target, op.method, body, {
        authorization: 'Bearer unrelated',
      })
      expect(mixed.status, describeOp(op)).toBe(401)
    }
  })

  it('checks origin before all operations, including methods without a JSON body', async () => {
    for (const op of operations) {
      const res = await person.request(path(op), op.method, undefined, {
        origin: 'https://unrelated.example',
      })
      expect(res.status, describeOp(op)).toBe(403)
      expect((await res.json()).code).toBe('UNTRUSTED_ORIGIN')
    }
    const missing = await app.request(origin + contract.base + '/economy/settlements/settle', {
      method: 'POST',
      headers: {
        host: new URL(origin).host,
        cookie: person.cookie,
        'content-type': 'application/json',
      },
      body: '{}',
    })
    expect(missing.status).toBe(403)
  })

  it('preserves operator-only middleware across the selected admin routes', async () => {
    for (const op of operations.filter((op) => op.source === 'admin')) {
      const res = await person.request(path(op), op.method, op.method === 'GET' ? undefined : {})
      expect(res.status, describeOp(op)).toBe(403)
      expect((await res.json()).code).toBe('ADMIN_REQUIRED')
    }
  })

  it('rejects malformed identifiers before data access on every parameterized operation', async () => {
    const broken: string[] = []
    for (const op of operations.filter((op) => op.path.includes(':'))) {
      const user = op.source === 'admin' ? operator : person
      const res = await user.request(
        path(op, 'bad%2Fid'),
        op.method,
        op.multipart ? new FormData() : op.method === 'GET' ? undefined : {},
      )
      if (res.status !== 400 || (await res.json()).code !== 'INVALID_RESOURCE_ID')
        broken.push(describeOp(op) + ' ' + res.status)
    }
    expect(broken).toEqual([])
  })

  it('limits JSON, refuses ambiguous query values and does not cache personal data', async () => {
    const request = (body: string) =>
      app.request(origin + contract.base + '/friends/request', {
        method: 'POST',
        headers: {
          host: new URL(origin).host,
          origin,
          cookie: person.cookie,
          'content-type': 'application/json',
        },
        body,
      })
    expect((await person.request('/wallet')).headers.get('cache-control')).toContain('no-store')
    expect((await person.request('/orders?limit=1&limit=5')).status).toBe(400)
    expect((await person.request('/orders?limit=101')).status).toBe(400)
    expect((await person.request('/orders?offset=-1')).status).toBe(400)
    expect(
      (await person.request('/me/shop', 'POST', {}, { 'content-type': 'text/plain' })).status,
    ).toBe(415)
    for (const invalid of ['{', '[]', 'true', 'null']) {
      const response = await request(invalid)
      expect(response.status, invalid).toBe(400)
      expect((await response.json()).code).toBe('INVALID_JSON_BODY')
    }
    const oversized = await request(JSON.stringify({ value: 'x'.repeat(129 * 1024) }))
    expect(oversized.status).toBe(413)
    expect((await oversized.json()).code).toBe('PAYLOAD_TOO_LARGE')
  })
  it('rejects full-only fields and nested order overrides before invoking legacy handlers', async () => {
    const room = '/channels/' + randomUUID() + '/messages'
    for (const injected of [
      { metadata: { shadowDelivery: { source: 'private' } } },
      { authorId: operator.id },
      {
        attachments: [
          { url: 'https://invalid.test', size: 1, contentType: 'text/plain', filename: 'note' },
        ],
      },
    ]) {
      const res = await person.request(room, 'POST', { content: 'Hello', ...injected })
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ code: 'INVALID_REQUEST_FIELDS' })
    }
    const checkout = await person.request('/shops/' + randomUUID() + '/orders', 'POST', {
      idempotencyKey: randomUUID(),
      items: [{ productId: randomUUID(), quantity: 1, price: 1 }],
    })
    expect(await checkout.json()).toEqual({ code: 'INVALID_REQUEST_FIELDS' })
    const query = await person.request('/wallet?admin=true')
    expect(await query.json()).toEqual({ code: 'INVALID_QUERY_FIELDS' })
  })

  it('shares login limits across gateways and keys business limits by account', async () => {
    const second = businessFixture()
    const headers = {
      'x-real-ip': '2001:db8::' + randomUUID().slice(0, 8).match(/.{4}/g)!.join(':'),
    }
    vi.stubEnv('SHADOWOB_DISABLE_RATE_LIMITS', '0')
    try {
      for (let n = 0; n < 20; n++) {
        const request = n % 2 === 0 ? call : second.call
        expect((await request('', '/api/auth/sign-up/email', 'POST', {}, headers)).status).toBe(400)
      }
      const blocked = await call('', '/api/auth/sign-up/email', 'POST', {}, headers)
      expect(blocked.status).toBe(429)
      expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0)
      const read = () => second.call(person.cookie, '/membership/me')
      for (let n = 0; n < 240; n++) {
        const response = n % 2 === 0 ? await person.request('/membership/me') : await read()
        expect(response.status).toBe(200)
        expect(response.headers.get('x-ratelimit-remaining')).toBe(String(239 - n))
      }
      const excess = await read()
      expect(excess.status).toBe(429)
      expect(Number(excess.headers.get('Retry-After'))).toBeGreaterThan(0)
      expect((await excess.json()).code).toBe('RATE_LIMITED')
      expect((await operator.request('/membership/me')).status).toBe(200)
    } finally {
      vi.stubEnv('SHADOWOB_DISABLE_RATE_LIMITS', '1')
    }
  })
})
