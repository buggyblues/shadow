import { monitorDevice } from '../sessions'
import type { Socket } from 'socket.io'
import type { Database } from '../../../db'
import { type AccountSite, readAccountCookie } from '../../../middleware/platform-account'
import { resolveAccount } from '../services/platform-account.service'
export async function identifySocketAccount(
  socket: Socket,
  db: Database,
  site: AccountSite | undefined,
) {
  const h = socket.handshake.headers
  if (!site || h.host?.toLowerCase() !== site.host || h.origin !== site.origin)
    throw Error('Invalid origin')
  if (h.authorization !== undefined || socket.handshake.auth?.token != null)
    throw Error('Expected a first-party session')
  const cookie = readAccountCookie(h.cookie, site.name)
  if (!cookie) throw Error('Missing cookie')
  const session = await resolveAccount(db, cookie)
  if (!session) throw Error('Session revoked')
  monitorDevice(
    socket,
    async () => (await resolveAccount(db, cookie))?.sessionId === session.sessionId,
  )
  socket.data.accountSession = true
  return session
}
