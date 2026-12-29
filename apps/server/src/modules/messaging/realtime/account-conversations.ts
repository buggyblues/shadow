import { ACCOUNT_EVENTS } from '../../../infrastructure/account-events'
import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import type { Server, Socket } from 'socket.io'
import { z } from 'zod'
import type { Database } from '../../../db'
import { currentAudience } from '../data/conversation-audience'

const input = z
  .object({
    channelId: z
      .string()
      .uuid()
      .transform((id) => id.toLowerCase()),
    active: z.boolean(),
  })
  .strict()
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const maxRooms = 16
const batchSize = 128
type Watch = { socket: Socket; channelId: string; stop: () => void }
type Group = { channelId: string; watchers: Set<Watch> }

// This gateway sends hints to first-party cookie sessions. Message content,
// thread history and reactions are still read through the scoped HTTP API.
export async function setupAccountConversations(io: Server, db: Database) {
  const [schema] = await db.execute<{ name: string }>(sql`select current_schema() as name`)
  if (!schema?.name) throw Error('Missing conversation namespace')
  const rooms = new Map<string, Group>()
  const pending = new Set<string>()
  let closed = false
  let running: Promise<void> | undefined
  let scheduled: ReturnType<typeof setImmediate> | undefined
  const deliver = async (group: Group, recipient?: string) => {
    const all = [...group.watchers].filter(
      (w) => !recipient || digest(w.socket.data.userId) === recipient,
    )
    for (let offset = 0; offset < all.length && !closed; offset += batchSize) {
      const batch = all.slice(offset, offset + batchSize)
      const allowed = await currentAudience(
        db,
        group.channelId,
        batch.map((w) => w.socket.data.sessionId),
      )
      if (closed) return
      for (const watch of batch) {
        const socket = watch.socket
        if (!group.watchers.has(watch)) continue
        if (!socket.connected || allowed.get(socket.data.sessionId) !== socket.data.userId) {
          watch.stop()
          continue
        }
        socket.emit(ACCOUNT_EVENTS.conversationChanged, { channelId: watch.channelId })
      }
    }
  }
  const flush = async () => {
    while (!closed && pending.size) {
      const [key] = pending
      if (!key) break
      pending.delete(key)
      const [room, recipient] = key.split(':')
      const group = rooms.get(room!)
      if (group)
        await deliver(group, recipient).catch(() =>
          console.warn('Conversation access check unavailable'),
        )
    }
  }
  const schedule = () => {
    if (closed || !pending.size || scheduled || running) return
    scheduled = setImmediate(() => {
      scheduled = undefined
      running = flush().finally(() => {
        running = undefined
        schedule()
      })
    })
  }
  const invalidate = (key: string) => {
    // Public invalidations carry the room digest. The optional second
    // digest scopes a read-position update to that account's devices only.
    if (!/^[a-f0-9]{64}(:[a-f0-9]{64})?$/.test(key)) return
    if (!closed && rooms.has(key.slice(0, 64))) {
      pending.add(key)
      schedule()
    }
  }
  const subscription = await db.$client.listen(
    'conversation_' + digest(schema.name).slice(0, 40),
    invalidate,
    () => {
      for (const key of rooms.keys()) invalidate(key)
    },
  )

  const connect = (socket: Socket) => {
    const { userId, sessionId, accountSession } = socket.data
    if (!userId || !sessionId || accountSession !== true) return
    const requested = new Map<string, Watch>()
    let windowEnds = 0,
      count = 0
    const update = async (payload: unknown) => {
      const parsed = input.safeParse(payload)
      if (closed || !parsed.success) return false
      const { channelId, active } = parsed.data
      requested.get(channelId)?.stop()
      if (!active) return true
      if (Date.now() >= windowEnds) {
        count = 0
        windowEnds = Date.now() + 60_000
      }
      if (++count > 120 || requested.size >= maxRooms) return false
      const key = digest(channelId)
      const watch: Watch = {
        channelId,
        socket,
        stop() {
          if (requested.get(channelId) !== watch) return
          requested.delete(channelId)
          const group = rooms.get(key)
          if (group?.watchers.delete(watch) && !group.watchers.size) {
            rooms.delete(key)
            pending.delete(key)
          }
        },
      }
      requested.set(channelId, watch)
      try {
        const allowed = await currentAudience(db, channelId, [sessionId])
        if (
          closed ||
          !socket.connected ||
          requested.get(channelId) !== watch ||
          allowed.get(sessionId) !== userId
        ) {
          watch.stop()
          return false
        }
        const group = rooms.get(key) ?? { channelId, watchers: new Set<Watch>() }
        group.watchers.add(watch)
        rooms.set(key, group)
        return true
      } catch {
        watch.stop()
        return false
      }
    }
    socket.on(ACCOUNT_EVENTS.watchConversation, async (payload: unknown, ack?: unknown) => {
      const ok = await update(payload)
      if (typeof ack === 'function') ack({ ok })
    })
    socket.once('disconnect', () => {
      for (const watch of requested.values()) watch.stop()
    })
  }
  io.on('connection', connect)
  return async () => {
    closed = true
    io.off('connection', connect)
    if (scheduled) clearImmediate(scheduled)
    pending.clear()
    rooms.clear()
    await Promise.all([running, subscription.unlisten()])
  }
}
