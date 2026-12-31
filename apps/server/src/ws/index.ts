import type { Socket, Server as SocketIOServer } from 'socket.io'
import { startAccountSignals } from '../bootstrap/account-signals'
import type { AppContainer } from '../bootstrap/services'
import { logger } from '../infrastructure/logger'
import { getRedisClient } from '../infrastructure/redis'
import { resolveAvatarUrl } from '../lib/avatar-url'
import { accountSite } from '../middleware/platform-account'
import { resolveBearer } from '../modules/identity/credentials'
import { identifySocketAccount } from '../modules/identity/realtime/account-session'
import { deviceActive, monitorDevice } from '../modules/identity/sessions'
import { setupChatGateway } from '../modules/messaging/realtime/chat.gateway'
import { validateRoomCommands } from '../modules/messaging/realtime/input'
import { setupPresenceGateway } from '../modules/messaging/realtime/presence.gateway'
import {
  checkAgentOnDelivery,
  conversationAdapter,
} from '../modules/messaging/realtime/room-adapter'
import { setupVoiceGateway } from '../modules/messaging/realtime/voice.gateway'
import { actorFromAuthenticatedUser } from '../security/actor'

const AUTHENTICATION_UNAVAILABLE_MESSAGE = 'Authentication unavailable'

function authenticationUnavailableError() {
  return new Error(AUTHENTICATION_UNAVAILABLE_MESSAGE)
}

async function hydrateSocketUser(
  socket: Socket,
  container: AppContainer,
  userId: string,
  user: {
    username?: string | null
    displayName?: string | null
    avatarUrl?: string | null
    isBot?: boolean | null
  } | null,
  fallbackUsername?: string | null,
) {
  const username = user?.username ?? fallbackUsername ?? userId
  socket.data.userId = userId
  socket.data.username = username
  socket.data.displayName = user?.displayName ?? username
  socket.data.avatarUrl = resolveAvatarUrl(container.resolve('mediaService'), user?.avatarUrl)
  socket.data.isBot = user?.isBot ?? false
}

async function authenticateSocketUser(socket: Socket, container: AppContainer, token: string) {
  const payload = await resolveBearer(container, token).catch((err) => {
    if (err.status === 401) throw new Error('Session revoked')
    throw authenticationUnavailableError()
  })
  if (!payload) throw Error('Invalid token')
  const user = await container
    .resolve('userDao')
    .findById(payload.userId)
    .catch(() => {
      throw authenticationUnavailableError()
    })
  if (!user) throw Error('Session revoked')
  const sessionId = payload.sessionId
  if (payload.typ === 'access' && sessionId) {
    socket.data.sessionId = sessionId
    if (payload.exp) socket.data.accessExpiresAt = payload.exp * 1000
    monitorDevice(
      socket,
      async () =>
        (!payload.exp || payload.exp * 1000 > Date.now()) &&
        (await deviceActive(container, payload.userId, sessionId)),
    )
  }
  if (payload.typ === 'agent') {
    const active = async () => {
      const current = await resolveBearer(container, token)
      return (
        current?.typ === 'agent' &&
        current.agentId === payload.agentId &&
        current.userId === payload.userId &&
        current.ownerId === payload.ownerId
      )
    }
    monitorDevice(socket, active)
    checkAgentOnDelivery(socket, active)
  }
  socket.data.actor = actorFromAuthenticatedUser(payload)
  await hydrateSocketUser(socket, container, payload.userId, user, payload.username)
}

export async function authenticateAccountSocket(socket: Socket, container: AppContainer) {
  const session = await identifySocketAccount(socket, container.resolve('db'), accountSite())
  const user = await container.resolve('userDao').findById(session.userId)
  if (!user || user.isBot) throw Error('Session revoked')
  socket.data.sessionId = session.sessionId
  socket.data.actor = actorFromAuthenticatedUser({
    userId: user.id,
    sessionId: session.sessionId,
    typ: 'access',
    tokenKind: 'account',
  })
  await hydrateSocketUser(socket, container, user.id, user)
}

export async function setupWebSocket(io: SocketIOServer, container: AppContainer) {
  io.adapter(conversationAdapter(container.resolve('db')))
  // Auth middleware for Socket.IO
  io.use(async (socket, next) => {
    const token = socket.handshake.auth.token as string | undefined

    if (!token) {
      if (token != null || !process.env.SHADOW_ACCOUNT_ORIGIN)
        return next(new Error('Authentication required'))
      try {
        await authenticateAccountSocket(socket, container)
        return next()
      } catch {
        return next(new Error('Authentication required'))
      }
    }

    try {
      await authenticateSocketUser(socket, container, token)
      next()
    } catch (err) {
      const message = err instanceof Error ? err.message : ''
      const clientMessage =
        message === AUTHENTICATION_UNAVAILABLE_MESSAGE
          ? AUTHENTICATION_UNAVAILABLE_MESSAGE
          : message === 'Session revoked'
            ? 'Session revoked'
            : 'Invalid token'
      logger.warn({ err, socketId: socket.id }, 'Socket authentication failed')
      next(new Error(clientMessage))
    }
  })

  // Initialize Redis for presence tracking
  getRedisClient()
    .then((redis) => {
      setupPresenceGateway(io, container, redis as import('redis').RedisClientType | null)
    })
    .catch((err) => {
      logger.error({ err }, 'Failed to initialize Redis for presence — falling back to local-only')
      setupPresenceGateway(io, container, null)
    })

  io.on('connection', validateRoomCommands)
  setupChatGateway(io, container)
  setupVoiceGateway(io, container)

  io.on('connection', (socket) => {
    // Personal domain events (DMs, membership and session revocation) have
    // their own audience, independent of account-only inbox subscriptions.
    const userId = socket.data.userId as string | undefined
    if (userId) void socket.join(`user:${userId}`)
    const sessionId = socket.data.sessionId as string | undefined
    if (sessionId) {
      void socket.join(`session:${sessionId}`)
    }
  })

  const stop = process.env.SHADOW_ACCOUNT_ORIGIN
    ? await startAccountSignals(io, container.resolve('db'))
    : async () => {}
  logger.info('WebSocket gateways initialized')
  return stop
}
