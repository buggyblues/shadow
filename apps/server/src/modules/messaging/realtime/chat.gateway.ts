import {
  getBotPresenceExpiresAt,
  type MessageMention,
  normalizeBotRuntimePresenceStatus,
  type PresenceChangePayload,
  type UserStatus,
} from '@shadowob/shared'
import type { Socket, Server as SocketIOServer } from 'socket.io'
import type { AppContainer } from '../../../bootstrap/services'
import { logger } from '../../../infrastructure/logger'
import { publishMessage } from '../messages/send'
import { hasOAuthLinkCards } from '../messages/shared'
import { sendMessageSchema } from '../validation/message.schema'

type PresenceStatus = 'online' | 'idle' | 'dnd' | 'offline'

async function canUseChannelRoom(container: AppContainer, channelId: string, userId: string) {
  const channelAccessService = container.resolve('channelAccessService')
  const access = await channelAccessService.getAccess(channelId, userId)
  return access.ok && !access.channel?.isArchived
}

export async function replayBotChannelMemberships(
  socket: Pick<Socket, 'emit'>,
  container: AppContainer,
  userId: string,
) {
  const channelMemberDao = container.resolve('channelMemberDao')
  const subscriptions = await channelMemberDao.listActive(userId)
  for (const { channelId, serverId } of subscriptions) {
    socket.emit('channel:member-added', {
      channelId,
      ...(serverId ? { serverId } : {}),
      existing: true,
    })
  }
}

async function emitChannelPresenceSnapshot(
  socket: Socket,
  container: AppContainer,
  channelId: string,
  currentUserId?: string,
) {
  // Security: actor=user socket, resource=channel:${channelId}, action=read,
  // scope=channel room access checked by channel:join, data class=channel-private presence.
  const channelMemberDao = container.resolve('channelMemberDao')
  const members = await channelMemberDao.getMembersWithUsers(channelId)
  socket.emit('presence:snapshot', {
    channelId,
    members: members
      .filter((member) => member.user)
      .map((member) => buildPresenceSnapshotMember(member, currentUserId)),
  })
}

function toSocketUserStatus(status: string): UserStatus {
  if (status === 'online' || status === 'idle' || status === 'dnd') return status
  return 'offline'
}

function buildPresenceSnapshotMember(
  member: {
    userId: string
    user?: {
      status?: string | null
      isBot?: boolean | null
    } | null
    bot?: {
      id?: string | null
      status?: string | null
      lastHeartbeat?: Date | string | null
    } | null
  },
  currentUserId?: string,
): PresenceChangePayload {
  const rawStatus =
    member.userId === currentUserId && member.user?.status === 'offline'
      ? 'online'
      : member.user?.status
  const lastHeartbeat = member.bot?.lastHeartbeat
    ? new Date(member.bot.lastHeartbeat).toISOString()
    : null
  const resolved = normalizeBotRuntimePresenceStatus({
    userStatus: rawStatus,
    botStatus: member.bot?.status,
    lastHeartbeat,
  })
  const status = member.user?.isBot
    ? toSocketUserStatus(resolved)
    : toSocketUserStatus(rawStatus ?? 'offline')

  return {
    userId: member.userId,
    status,
    botId: member.bot?.id ?? null,
    botStatus: member.bot?.status ?? null,
    lastHeartbeat,
    expiresAt: getBotPresenceExpiresAt(lastHeartbeat),
  }
}

export function setupChatGateway(io: SocketIOServer, container: AppContainer): void {
  io.on('connection', (socket: Socket) => {
    const userId = socket.data.userId as string | undefined
    logger.info({ socketId: socket.id, userId }, 'Client connected')

    if (userId && socket.data.isBot) {
      void replayBotChannelMemberships(socket, container, userId).catch((err) => {
        logger.warn(
          { err, socketId: socket.id, userId },
          'Failed to replay bot channel memberships',
        )
      })
    }

    // channel:join
    socket.on(
      'channel:join',
      async ({ channelId }: { channelId: string }, ack?: (res: { ok: boolean }) => void) => {
        // Verify channel membership before joining the room
        if (userId) {
          try {
            const allowed = await canUseChannelRoom(container, channelId, userId)
            if (!allowed) {
              logger.warn({ userId, channelId }, 'Denied channel:join — not a member')
              if (typeof ack === 'function') ack({ ok: false })
              return
            }
          } catch (err) {
            logger.warn(
              { err, userId, channelId },
              'channel:join membership check failed — denying join',
            )
            if (typeof ack === 'function') ack({ ok: false })
            return
          }
        }

        await socket.join(`channel:${channelId}`)
        if (userId) {
          try {
            const userDao = container.resolve('userDao')
            const user = await userDao.findById(userId)
            if (user?.status === 'offline') {
              await userDao.updateStatus(userId, 'online')
              io.to(`channel:${channelId}`).emit('presence:change', {
                userId,
                status: 'online' satisfies PresenceStatus,
              })
            }
          } catch (err) {
            logger.warn({ err, userId, channelId }, 'Failed to refresh joining user presence')
          }
        }
        try {
          await emitChannelPresenceSnapshot(socket, container, channelId, userId)
        } catch (err) {
          logger.warn({ err, userId, channelId }, 'Failed to emit channel presence snapshot')
        }
        logger.info({ userId, channelId, socketId: socket.id }, 'Joined channel room')
        // Send ack if client provided a callback
        if (typeof ack === 'function') {
          ack({ ok: true })
        }
      },
    )

    // channel:leave
    socket.on('channel:leave', async ({ channelId }: { channelId: string }) => {
      await socket.leave(`channel:${channelId}`)
      logger.info({ userId, channelId, socketId: socket.id }, 'Left channel room')
    })

    // thread:join
    socket.on(
      'thread:join',
      async ({ threadId }: { threadId: string }, ack?: (res: { ok: boolean }) => void) => {
        if (!userId) {
          if (typeof ack === 'function') ack({ ok: false })
          return
        }

        try {
          const messageService = container.resolve('messageService')
          const thread = await messageService.getThread(threadId)
          const allowed = await canUseChannelRoom(container, thread.channelId, userId)
          if (!allowed) {
            logger.warn({ userId, threadId, channelId: thread.channelId }, 'Denied thread:join')
            if (typeof ack === 'function') ack({ ok: false })
            return
          }
          await socket.join(`thread:${threadId}`)
          logger.info({ userId, threadId, socketId: socket.id }, 'Joined thread room')
          if (typeof ack === 'function') ack({ ok: true })
        } catch (err) {
          logger.warn({ err, userId, threadId }, 'thread:join failed')
          if (typeof ack === 'function') ack({ ok: false })
        }
      },
    )

    // thread:leave
    socket.on('thread:leave', async ({ threadId }: { threadId: string }) => {
      await socket.leave(`thread:${threadId}`)
      logger.info({ userId, threadId, socketId: socket.id }, 'Left thread room')
    })

    // message:send
    socket.on(
      'message:send',
      async (data: {
        channelId: string
        content: string
        threadId?: string
        replyToId?: string
        mentions?: MessageMention[]
        metadata?: Record<string, unknown>
      }) => {
        if (!userId) return

        try {
          const parsed = sendMessageSchema.safeParse({
            content: data.content,
            threadId: data.threadId,
            replyToId: data.replyToId,
            mentions: data.mentions,
            metadata: data.metadata,
          })
          if (!parsed.success) {
            socket.emit('error', { message: parsed.error.issues[0]?.message ?? 'Invalid message' })
            return
          }

          if (hasOAuthLinkCards(parsed.data.metadata)) {
            socket.emit('error', { message: 'OAuth link cards must be sent through OAuth APIs' })
            return
          }
          const channel = await container
            .resolve('channelAccessService')
            .assertCanSend(data.channelId, userId)
          await publishMessage(container, data.channelId, userId, parsed.data, channel.kind)
        } catch (error) {
          const status = (error as { status?: number })?.status
          const msg =
            status && status >= 400 && status < 500 && error instanceof Error
              ? error.message
              : 'Failed to send message'
          socket.emit('error', { message: msg })
        }
      },
    )

    // message:typing
    socket.on(
      'message:typing',
      async ({ channelId, typing }: { channelId: string; typing?: boolean }) => {
        if (!userId) return
        const allowed = await canUseChannelRoom(container, channelId, userId).catch(() => false)
        if (!allowed) return
        const username = socket.data.username as string
        const displayName = socket.data.displayName as string | undefined
        socket.to(`channel:${channelId}`).emit('message:typing', {
          channelId,
          userId,
          username,
          displayName: displayName ?? username,
          typing: typing !== false,
        })
      },
    )

    // Disconnect
    socket.on('disconnect', (reason) => {
      logger.info({ socketId: socket.id, userId, reason }, 'Client disconnected')
    })
  })
}
