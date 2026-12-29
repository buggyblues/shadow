import type { Server } from 'socket.io'
import type { AppContainer } from './services'
import type { AccountSite } from '../middleware/platform-account'
import { identifySocketAccount } from '../modules/identity/realtime/account-session'
import { startAccountSignals } from './account-signals'
import { setupWebSocket } from '../ws'

export async function startRealtime(
  io: Server,
  container: AppContainer,
  sites?: ReadonlyMap<string, AccountSite>,
) {
  if (!sites) return setupWebSocket(io, container)
  const db = container.resolve('db')
  io.use(async (socket, next) => {
    try {
      const session = await identifySocketAccount(
        socket,
        db,
        sites.get(socket.handshake.headers.host?.toLowerCase() || ''),
      )
      socket.data.userId = session.userId
      socket.data.sessionId = session.sessionId
      next()
    } catch {
      next(Error('Authentication required'))
    }
  })
  const stopNotifications = await startAccountSignals(io, db)
  io.on('connection', (socket) => {
    void socket.join('session:' + socket.data.sessionId)
  })

  return stopNotifications
}
