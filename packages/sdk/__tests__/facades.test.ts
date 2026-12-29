import { afterEach, expect, it, vi } from 'vitest'
import { ShadowClient } from '../src/client'
import { ShadowPlatformClient, ShadowRequestError } from '../src/platform'

afterEach(() => vi.unstubAllGlobals())

it('installs every domain method exactly once on its transport', () => {
  for (const [client, groups] of [
    [ShadowClient, import.meta.glob('../src/rest/*.ts', { eager: true })],
    [ShadowPlatformClient, import.meta.glob('../src/account/*.ts', { eager: true })],
  ] as const) {
    const expected = new Map<string, unknown>()
    for (const module of Object.values(groups)) {
      for (const [name, group] of Object.entries(module as Record<string, unknown>)) {
        if (!name.endsWith('Methods') || typeof group !== 'function') continue
        for (const method of Object.getOwnPropertyNames(group.prototype)) {
          if (method === 'constructor') continue
          expect(expected.has(method), name + '.' + method).toBe(false)
          expected.set(method, Reflect.get(group.prototype, method))
        }
      }
    }
    expect(expected.size).toBeGreaterThan(0)
    expect(
      Object.getOwnPropertyNames(client.prototype)
        .filter((key) => key !== 'constructor')
        .sort(),
    ).toEqual([...expected.keys()].sort())
    for (const [key, method] of expected) expect(Reflect.get(client.prototype, key)).toBe(method)
  }
})

it('only sends the account bearer to the exact origin when downloading', async () => {
  const send = vi.fn(() => Promise.resolve(new Response('example')))
  vi.stubGlobal('fetch', send)
  const client = new ShadowClient('https://files.test', 'one')
  for (const url of [
    'https://files.test.example/image',
    'https://files.test:444/image',
    'http://files.test/image',
  ]) {
    await client.downloadFile(url)
    expect(send).toHaveBeenLastCalledWith(url, { headers: {}, redirect: 'follow' })
  }
  await client.downloadFile('/image')
  expect(send).toHaveBeenLastCalledWith('https://files.test/image', {
    headers: { Authorization: 'Bearer one' },
    redirect: 'follow',
  })
})

it('exposes the same status and code on both transports', async () => {
  vi.stubGlobal('fetch', () => Promise.resolve(Response.json({ code: 'EXPIRED' }, { status: 401 })))
  const clients = [
    new ShadowPlatformClient('https://account.test').me(),
    new ShadowClient('https://account.test', 'test').getMe(),
  ]
  for (const result of await Promise.allSettled(clients)) {
    expect(result.status).toBe('rejected')
    if (result.status === 'rejected') {
      expect(result.reason).toBeInstanceOf(ShadowRequestError)
      expect(result.reason).toMatchObject({ status: 401, code: 'EXPIRED' })
    }
  }
})

it('loads recharge detail from the authenticated order endpoint', async () => {
  const send = vi.fn(async () => Response.json({ order: { heldCoins: 20 } }))
  vi.stubGlobal('fetch', send)
  const client = new ShadowClient('https://account.test', 'one')
  const orderId = '314ac879-fbc8-441d-b67d-83a82b51f6ea'
  expect((await client.getRechargeDetail(orderId)).order.heldCoins).toBe(20)
  expect(send).toHaveBeenCalledWith(
    'https://account.test/api/v1/recharge/orders/' + orderId,
    expect.anything(),
  )
  await expect(client.getRechargeDetail('../config')).rejects.toThrow()
  expect(send).toHaveBeenCalledTimes(1)
})
