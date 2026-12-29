import { Adapter, type BroadcastOptions } from 'socket.io-adapter'
import type { Socket, Namespace } from 'socket.io'
import type { Database } from '../../../db'
import { logger } from '../../../infrastructure/logger'
import {
  currentRoomAudience,
  type ConversationRoom,
  type SocketGrant,
} from '../data/conversation-audience'

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const validators = new WeakMap<Socket, () => Promise<boolean>>()
export function checkAgentOnDelivery(socket: Socket, validate: () => Promise<boolean>) {
  validators.set(socket, validate)
}

type Packet = { data?: [string, { channelId?: string }] }

function conversation(packet: Packet, options: BroadcastOptions): ConversationRoom | null {
  let thread: string | undefined
  for (const room of options.rooms) {
    if (room.startsWith('channel:') || room.startsWith('voice:'))
      return { kind: 'channel', id: room.split(':')[1] ?? '' }
    if (room.startsWith('thread:')) thread = room.slice(7)
  }
  if (thread) return { kind: 'thread', id: thread }
  // Direct peers and support participants can receive a first message
  // through their user room before subscribing to a channel.
  const [event, data] = packet.data ?? []
  if (event === 'message:new') return { kind: 'channel', id: data?.channelId ?? '' }
  return null
}

async function grant(socket: Socket): Promise<SocketGrant | null> {
  const { userId, sessionId, accountSession, accessExpiresAt } = socket.data
  if (!socket.connected || !userId || (accessExpiresAt && accessExpiresAt <= Date.now()))
    return null
  const verify = validators.get(socket)
  if (verify)
    return (await verify().catch(() => false)) ? { id: socket.id, userId, kind: 'agent' } : null
  if (!sessionId) return null
  return { id: socket.id, userId, sessionId, kind: accountSession ? 'browser' : 'device' }
}

// A room subscription is only a candidate list. Delivery checks live grants
// even after a logout, block or role change committed on a different node.
// Snapshot socket IDs before queuing so new subscribers cannot receive history.
export function conversationAdapter(db: Database): typeof Adapter {
  return class ConversationAdapter extends Adapter {
    private readonly pending = new Map<string, Promise<void>>()
    private closed = false
    override close() {
      this.closed = true
      this.pending.clear()
      return super.close()
    }

    override broadcast(packet: Packet, opts: BroadcastOptions) {
      this.dispatch(packet, opts, (scoped) => {
        if (scoped) super.broadcast(packet, scoped)
      })
    }
    override broadcastWithAck(...args: Parameters<Adapter['broadcastWithAck']>) {
      const [packet, opts, count, ack] = args
      this.dispatch(packet, opts, (scoped) => {
        if (scoped) super.broadcastWithAck(packet, scoped, count, ack)
        else count(0)
      })
    }
    private dispatch(
      packet: Packet,
      opts: BroadcastOptions,
      send: (options?: BroadcastOptions) => void,
    ) {
      const target = conversation(packet, opts)
      if (!target) {
        send(opts)
        return
      }
      if (!uuid.test(target.id) || this.closed) {
        send()
        return
      }
      const ids = new Set<string>()
      for (const room of opts.rooms) for (const id of this.rooms.get(room) ?? []) ids.add(id)
      if (!ids.size) {
        send()
        return
      }
      const key = target.kind + ':' + target.id
      const previous = this.pending.get(key) ?? Promise.resolve()
      const task = previous
        .then(async () => {
          const allowed = new Set<string>()
          const sockets = (this.nsp as Namespace).sockets
          const candidates = [...ids]
          for (let i = 0; i < candidates.length && !this.closed; i += 128) {
            const batch = candidates.slice(i, i + 128)
            const grants = await Promise.all(
              batch.map((id) => {
                const socket = sockets.get(id)
                return socket ? grant(socket) : null
              }),
            )
            const valid = await currentRoomAudience(
              db,
              target,
              grants.filter((g): g is SocketGrant => !!g),
            )
            for (const id of batch) {
              const socket = sockets.get(id)
              if (!socket?.connected) continue
              if (!valid.has(id) || valid.get(id) !== socket.data.userId) {
                for (const room of opts.rooms)
                  if (/^(channel|thread|voice):/.test(room)) void socket.leave(room)
                continue
              }
              if ([...opts.rooms].some((room) => socket.rooms.has(room))) allowed.add(id)
            }
          }
          // In Socket.IO an empty room set means broadcast to the namespace.
          send(!this.closed && allowed.size ? { ...opts, rooms: allowed } : undefined)
        })
        .catch((err) => {
          logger.warn({ err, kind: target.kind }, 'Conversation delivery check failed')
          send()
        })
        .finally(() => {
          if (this.pending.get(key) === task) this.pending.delete(key)
        })
      this.pending.set(key, task)
    }
  }
}
