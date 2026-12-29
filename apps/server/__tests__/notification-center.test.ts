import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { Server } from 'socket.io'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Database } from '../src/db'
import {
  openInboxToken,
  sealInboxToken,
} from '../src/modules/notifications/services/notification-center-tokens'
import { setupNotificationCenter } from '../src/modules/notifications/realtime/notification-center'

const session = { userId: randomUUID(), sessionId: randomUUID() }
beforeEach(() => {
  vi.stubEnv('JWT_SECRET', randomUUID())
})
afterEach(() => {
  vi.unstubAllEnvs()
})

it('preserves bigint delivery positions without exposing a reusable authority', () => {
  for (const position of ['1', '9223372036854775807']) {
    const token = sealInboxToken(session, 'watermark', position)
    expect(openInboxToken(session, 'watermark', token)).toBe(position)
    expect(openInboxToken(session, 'unread', token)).toBeUndefined()
    expect(
      openInboxToken({ ...session, sessionId: randomUUID() }, 'watermark', token),
    ).toBeUndefined()
    expect(openInboxToken({ ...session, userId: randomUUID() }, 'watermark', token)).toBeUndefined()
  }
})
it('rejects modified tokens, noncanonical encodings and mismatched page filters', () => {
  const token = sealInboxToken(session, 'all', '17')
  const replacement = token[0] === 'A' ? 'B' : 'A'
  for (const invalid of [
    token + '=',
    token.slice(1),
    replacement + token.slice(1),
    token.repeat(100),
  ])
    expect(openInboxToken(session, 'all', invalid)).toBeUndefined()
  expect(openInboxToken(session, 'unread', token)).toBeUndefined()
  expect(openInboxToken(session, 'watermark', token)).toBeUndefined()
  vi.stubEnv('JWT_SECRET', randomUUID())
  expect(openInboxToken(session, 'all', token)).toBeUndefined()
})

it('batches invalidations, verifies the session owner and excludes bearer clients', async () => {
  const io = new EventEmitter()
  const sessions = Array.from({ length: 257 }, () => ({ id: randomUUID(), actor_id: randomUUID() }))
  const execute = vi
    .fn()
    .mockResolvedValueOnce([{ name: 'private' }])
    .mockResolvedValue(sessions)
  const unlisten = vi.fn()
  const listen = vi.fn().mockResolvedValue({ unlisten })
  const stop = await setupNotificationCenter(
    io as unknown as Server,
    {
      execute,
      $client: { listen },
    } as unknown as Database,
  )
  const [, signal, reconnect] = listen.mock.calls[0]!
  const open = (
    userId: string,
    sessionId: string,
    accountSession: boolean,
    receive: () => void,
  ) => {
    const socket = Object.assign(new EventEmitter(), {
      data: { userId, sessionId, accountSession },
      connected: true,
      disconnect: vi.fn(() => {
        socket.emit('disconnect')
      }),
    })
    socket.on('notification:changed', receive)
    socket.on('project:changed', receive)
    io.emit('connection', socket)
    return socket
  }
  const received = vi.fn(),
    forbidden = vi.fn()
  const peers = sessions.map(({ actor_id, id }) => open(actor_id, id, true, received))
  const first = sessions[0]!
  const keys = sessions.map((s) => createHash('sha256').update(s.actor_id).digest('hex'))
  const wrongOwner = open(first.actor_id, sessions[1]!.id, true, forbidden)
  open(first.actor_id, first.id, false, forbidden)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    for (const key of keys) {
      signal(key)
      signal(key)
      signal('project:' + key)
    }
    await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(2 * peers.length))
    expect(received.mock.calls.every((args) => args.length === 0)).toBe(true)
    expect(wrongOwner.disconnect).toHaveBeenCalledWith(true)
    expect(execute).toHaveBeenCalledTimes(3) // namespace and two bounded batches
    execute.mockRejectedValueOnce(Error('private database details'))
    signal(keys[0])
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith('Notification session check unavailable'),
    )
    expect(received).toHaveBeenCalledTimes(2 * peers.length)
    reconnect()
    await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(4 * peers.length))
    expect(forbidden).not.toHaveBeenCalled()
  } finally {
    warn.mockRestore()
    await stop()
  }
  expect(unlisten).toHaveBeenCalledTimes(1)
  expect(io.listenerCount('connection')).toBe(0)
})
