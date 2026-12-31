import { ACCOUNT_EVENTS, type BusinessConversationWatch } from '../business'

export type ConversationChange = 'ready' | 'changed' | 'unavailable' | 'disconnected'
export type ConversationListener = (reason: ConversationChange) => void
/** A first-party Socket.IO connection. Supply a separate connection per account. */
export interface AccountEventSocket {
  readonly connected: boolean
  on(name: string, handler: (payload?: unknown) => void): unknown
  off(name: string, handler: (payload?: unknown) => void): unknown
  emit(name: string, payload: BusinessConversationWatch, ack?: (value: unknown) => void): unknown
}
type Subscription = {
  listeners: Set<ConversationListener>
  stop: () => void
  current: () => ConversationChange | undefined
}
const active = new WeakMap<AccountEventSocket, Map<string, Subscription>>()

/** Rebind watches on connection and coalesce consumers of the same channel.
 * Fetch a fresh snapshot on both ready and changed, subject to current access. */
export function watchConversation(
  socket: AccountEventSocket,
  channelId: string,
  listener: ConversationListener,
): () => void {
  if (!/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(channelId))
    throw TypeError('Expected a channel UUID')
  const id = channelId.toLowerCase()
  const groups = active.get(socket) ?? new Map<string, Subscription>()
  active.set(socket, groups)
  let sub = groups.get(id)
  const update: ConversationListener = (reason) => listener(reason)
  if (!sub) {
    const listeners = new Set<ConversationListener>([update])
    let state: ConversationChange | undefined
    let sequence = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const notify = (reason: ConversationChange) => {
      state = reason === 'changed' ? 'ready' : reason
      for (const fn of [...listeners]) fn(reason)
    }
    const cancel = () => {
      sequence++
      clearTimeout(timer)
    }
    const bind = () => {
      cancel()
      state = undefined
      const version = sequence
      const complete = (reply: unknown) => {
        if (sequence !== version) return
        cancel()
        notify((reply as { ok?: unknown } | null)?.ok === true ? 'ready' : 'unavailable')
      }
      timer = setTimeout(() => complete(null), 5000)
      socket.emit(ACCOUNT_EVENTS.watchConversation, { channelId: id, active: true }, complete)
    }
    const disconnect = () => {
      cancel()
      notify('disconnected')
    }
    const changed = (payload: unknown) => {
      if ((payload as { channelId?: unknown } | null)?.channelId === id) notify('changed')
    }
    const stop = () => {
      cancel()
      listeners.clear()
      socket.off('connect', bind)
      socket.off('disconnect', disconnect)
      socket.off(ACCOUNT_EVENTS.conversationChanged, changed)
      if (socket.connected)
        socket.emit(ACCOUNT_EVENTS.watchConversation, { channelId: id, active: false })
      groups.delete(id)
    }
    sub = { listeners, stop, current: () => state }
    groups.set(id, sub)
    socket.on('connect', bind)
    socket.on('disconnect', disconnect)
    socket.on(ACCOUNT_EVENTS.conversationChanged, changed)
    if (socket.connected) bind()
  } else {
    sub.listeners.add(update)
    const existing = sub.current()
    if (existing) update(existing)
  }
  const current = sub
  return () => {
    if (current.listeners.delete(update) && !current.listeners.size) current.stop()
  }
}

export function closeConversationWatches(socket: AccountEventSocket) {
  for (const subscription of active.get(socket)?.values() ?? []) subscription.stop()
  active.delete(socket)
}
