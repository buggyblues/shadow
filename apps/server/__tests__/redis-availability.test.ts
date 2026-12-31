import { once } from 'node:events'
import { createServer, type Socket } from 'node:net'
import { Hono } from 'hono'
import { it, expect, vi } from 'vitest'
import { getRedisClient, closeRedisClient } from '../src/infrastructure/redis'
import { createRateLimitMiddleware } from '../src/middleware/rate-limit.middleware'

it('shares the handshake, bounds a stalled Redis connection and never executes a rate-limited write on uncertainty', async () => {
  const sockets = new Set<Socket>()
  let accepted = 0
  // Only accept the TCP connection. Never answer the Redis handshake.
  const unavailable = createServer((socket) => {
    accepted++
    sockets.add(socket)
    socket.on('error', () => {})
    socket.once('close', () => sockets.delete(socket))
  })
  unavailable.listen(0, '127.0.0.1')
  await once(unavailable, 'listening')
  const address = unavailable.address()
  if (!address || typeof address === 'string') throw Error('Missing loopback port')
  vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:' + address.port)
  vi.stubEnv('SHADOWOB_DISABLE_RATE_LIMITS', 'false')
  const write = vi.fn(() => new Response('unexpected'))
  const app = new Hono()
  app.post(
    '/command',
    createRateLimitMiddleware({ namespace: 'test-unavailable', windowMs: 60000, limit: 2 }),
    write,
  )
  try {
    const calls = Array.from({ length: 6 }, () => app.request('/command', { method: 'POST' }))
    await vi.waitFor(() => expect(accepted).toBe(1))
    const replies = await Promise.all(calls)
    for (const reply of replies) {
      expect(reply.status).toBe(503)
      expect(reply.headers.get('retry-after')).toBeTruthy()
      expect(await reply.json()).toEqual({ ok: false, code: 'RATE_LIMIT_UNAVAILABLE' })
    }
    expect(write).not.toHaveBeenCalled()
    expect(accepted).toBe(1)
  } finally {
    for (const socket of sockets) socket.destroy()
    await closeRedisClient()
    await new Promise<void>((done) => unavailable.close(() => done()))
    vi.unstubAllEnvs()
  }
  vi.stubEnv('REDIS_URL', '')
  try {
    expect(await getRedisClient()).toBeNull()
  } finally {
    vi.unstubAllEnvs()
  }
}, 12000)
