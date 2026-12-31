import { ACCOUNT_EVENTS } from '../../infrastructure/account-events'
import type { Server, Socket } from 'socket.io'
import type { AppContainer } from '../../bootstrap/services'

export async function deviceActive(container: AppContainer, userId: string, sessionId: string) {
  return container.resolve('userSessionDao').isLive(userId, sessionId)
}

export function disconnectDevice(io: Server, id: string, current?: boolean) {
  const room = io.to('session:' + id)
  room.emit(ACCOUNT_EVENTS.sessionRevoked, {
    sessionId: id,
    ...(current === undefined ? {} : { current }),
  })
  room.disconnectSockets?.(true)
}

// Incoming packets are checked immediately. Idle subscriptions also expire
// when another node revokes the session or the token reaches its deadline.
export function monitorDevice(socket: Socket, check: () => Promise<boolean>) {
  const validate = async () => {
    const valid = await check().catch(() => false)
    if (!valid) socket.disconnect(true)
    return valid
  }
  socket.use(async (_packet, next) => {
    if (await validate()) next()
  })
  const heartbeat = setInterval(() => {
    void validate()
  }, 10_000)
  heartbeat.unref()
  socket.conn.once('close', () => clearInterval(heartbeat))
}
