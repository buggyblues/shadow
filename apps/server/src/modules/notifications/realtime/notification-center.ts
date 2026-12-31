import { ACCOUNT_EVENTS } from '../../../infrastructure/account-events'
import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import type { Server, Socket } from 'socket.io'
import type { Database } from '../../../db'

import { z } from 'zod'
import { withProject, projectKey } from '../../projects/services/project-services'
import { ProjectChannels, channelKey } from '../../projects/services/project-channels'
const typing = z.object({ projectId: projectKey, channelId: channelKey }).strict()
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
type Change = (typeof ACCOUNT_EVENTS)['turnChanged' | 'projectChanged' | 'notificationChanged']
const batchSize = 256

// The account API and creative service write to the same schema. A commit
// invalidates each local session once. No item data travels over Socket.IO.
export async function setupNotificationCenter(io: Server, db: Database) {
  const [schema] = await db.execute<{ name: string }>(sql`select current_schema() as name`)
  if (!schema?.name) throw Error('Missing notification namespace')
  const clients = new Map<string, Set<Socket>>()
  const pending = new Map<Socket, Set<Change>>()
  const channel = 'notification_' + digest(schema.name).slice(0, 40)
  let closed = false
  let scheduled: ReturnType<typeof setImmediate> | undefined
  let running: Promise<void> | undefined

  const subscribe = (socket: Socket) => {
    const { accountSession, userId, sessionId } = socket.data
    if (accountSession !== true || !userId || !sessionId) return
    const key = digest(userId)
    const group = clients.get(key) ?? new Set<Socket>()
    clients.set(key, group)
    group.add(socket)
    let lastTyping = 0
    socket.on(ACCOUNT_EVENTS.projectTyping, async (payload: unknown) => {
      if (Date.now() - lastTyping < 1200) return
      lastTyping = Date.now()
      const parsed = typing.safeParse(payload)
      if (!parsed.success) return
      const { projectId, channelId } = parsed.data
      try {
        const audience = await withProject(
          db,
          { userId, sessionId },
          projectId,
          async (tx, role) => {
            await new ProjectChannels(tx, projectId, userId, role).room(channelId)
            return tx.execute<{
              recipient: string
              name: string
              live: string
            }>(sql`SELECT a.actor_id AS recipient,p.payload->>'name' AS name,s.id AS live FROM studio_service_access_v1 a JOIN platform_creators p ON p.id=${userId}
       JOIN platform_account_sessions s ON s.actor_id=a.actor_id AND s.expires_at>clock_timestamp()
       WHERE a.project_key=${projectId} AND a.actor_id<>${userId}`)
          },
        )
        for (const { recipient, name, live } of audience ?? [])
          for (const peer of clients.get(digest(recipient)) ?? []) {
            if (
              peer.connected &&
              peer.data.sessionId === live &&
              peer.data.projectWatch === JSON.stringify([projectId, channelId])
            )
              peer.volatile.emit(ACCOUNT_EVENTS.projectTyping, { projectId, channelId, name })
          }
      } catch {
        /* Removed members and archived rooms cannot publish. */
      }
    })
    socket.on(ACCOUNT_EVENTS.projectWatch, (payload: unknown) => {
      const parsed = typing.safeParse(payload)
      socket.data.projectWatch = parsed.success
        ? JSON.stringify([parsed.data.projectId, parsed.data.channelId])
        : undefined
    })
    socket.once('disconnect', () => {
      pending.delete(socket)
      group.delete(socket)
      if (!group.size) clients.delete(key)
    })
  }

  // A project update can invalidate hundreds of accounts at once. Recheck
  // live cookie sessions in bounded batches, including across account nodes.
  const deliver = async (batch: Map<Socket, Set<Change>>) => {
    const peers = [...batch.keys()]
    const values = (field: 'sessionId' | 'userId') =>
      sql.join(
        [...new Set(peers.map((s) => s.data[field]))].map((id) => sql`${id}`),
        sql`,`,
      )
    const sessions = await db.execute<{ id: string; actor_id: string }>(sql`
      SELECT id,actor_id FROM platform_account_sessions
      WHERE actor_id IN (${values('userId')}) AND id IN (${values('sessionId')})
        AND expires_at>clock_timestamp()`)
    if (closed) return
    const owners = new Map(sessions.map((s) => [s.id, s.actor_id]))
    for (const [socket, changes] of batch) {
      if (!socket.connected) continue
      if (owners.get(socket.data.sessionId) !== socket.data.userId) socket.disconnect(true)
      else for (const event of changes) socket.emit(event)
    }
  }

  const flush = async () => {
    while (pending.size && !closed) {
      const batch = new Map<Socket, Set<Change>>()
      for (const [socket, changes] of pending) {
        pending.delete(socket)
        batch.set(socket, changes)
        if (batch.size >= batchSize) break
      }
      // A missed hint cannot acknowledge an entry. Never emit on a failed
      // session lookup. Persistent state is refreshed on reconnect.
      await deliver(batch).catch(() => {
        console.warn('Notification session check unavailable')
      })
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
  const invalidate = (key: string, ...changes: Change[]) => {
    const group = clients.get(key)
    if (closed || !group?.size) return
    for (const socket of group) {
      const events = pending.get(socket) ?? new Set<Change>()
      for (const event of changes) events.add(event)
      pending.set(socket, events)
    }
    schedule()
  }
  const subscription = await db.$client.listen(
    channel,
    (signal) => {
      if (signal.startsWith('project:')) invalidate(signal.slice(8), ACCOUNT_EVENTS.projectChanged)
      else if (signal.startsWith('turn:')) invalidate(signal.slice(5), ACCOUNT_EVENTS.turnChanged)
      else invalidate(signal, ACCOUNT_EVENTS.notificationChanged)
    },
    () => {
      for (const key of clients.keys())
        invalidate(key, ACCOUNT_EVENTS.notificationChanged, ACCOUNT_EVENTS.projectChanged)
    },
  )
  io.on('connection', subscribe)
  return async () => {
    closed = true
    io.off('connection', subscribe)
    if (scheduled) clearImmediate(scheduled)
    pending.clear()
    clients.clear()
    await Promise.all([running, subscription.unlisten()])
  }
}
