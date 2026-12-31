import { afterEach, expect, it, vi } from 'vitest'
import { ACCOUNT_EVENTS } from '../src/business'
import { watchConversation, closeConversationWatches } from '../src/account/conversations'

const id = '470e8400-e29b-41d4-a716-446655440001'
function setup() {
  const handlers = new Map<string, Set<(data?: unknown) => void>>()
  const emit = vi.fn()
  return {
    emit,
    connected: true,
    on(name: string, handler: (data?: unknown) => void) {
      if (!handlers.has(name)) handlers.set(name, new Set())
      handlers.get(name)!.add(handler)
    },
    off(name: string, handler: (data?: unknown) => void) {
      handlers.get(name)?.delete(handler)
    },
    fire(name: string, data?: unknown) {
      for (const handler of handlers.get(name) ?? []) handler(data)
    },
  }
}
afterEach(() => {
  vi.useRealTimers()
})

it('coalesces readers, filters unrelated frames and ignores stale reconnect acknowledgments', () => {
  const socket = setup(),
    first = vi.fn(),
    next = vi.fn()
  const stop = watchConversation(socket, id, first)
  const oldAck = socket.emit.mock.calls[0]![2]
  socket.fire('disconnect')
  socket.fire('connect')
  oldAck({ ok: true })
  expect(first.mock.calls).toEqual([['disconnected']])
  socket.emit.mock.calls[1]![2]({ ok: true })
  const release = watchConversation(socket, id.toUpperCase(), next)
  expect(next.mock.calls).toEqual([['ready']])
  socket.fire(ACCOUNT_EVENTS.conversationChanged, { channelId: 'other' })
  expect(socket.emit).toHaveBeenCalledTimes(2)
  stop()
  stop()
  socket.fire(ACCOUNT_EVENTS.conversationChanged, { channelId: id })
  expect(first.mock.calls).toEqual([['disconnected'], ['ready']])
  expect(next.mock.calls).toEqual([['ready'], ['changed']])
  release()
  expect(socket.emit).toHaveBeenLastCalledWith(ACCOUNT_EVENTS.watchConversation, {
    channelId: id,
    active: false,
  })
  socket.fire('connect')
  expect(socket.emit).toHaveBeenCalledTimes(3)
})
it('reports an unavailable subscription and cancels every outstanding callback on logout', () => {
  vi.useFakeTimers()
  const socket = setup(),
    listener = vi.fn()
  expect(() => watchConversation(socket, 'invalid', listener)).toThrow()
  watchConversation(socket, id, listener)
  vi.advanceTimersByTime(5000)
  expect(listener.mock.calls).toEqual([['unavailable']])
  socket.fire('connect')
  closeConversationWatches(socket)
  socket.emit.mock.calls[1]![2]({ ok: true })
  socket.fire(ACCOUNT_EVENTS.conversationChanged, { channelId: id })
  vi.advanceTimersByTime(5000)
  expect(listener).toHaveBeenCalledTimes(1)
})
