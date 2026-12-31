import { Hono } from 'hono'
import { deviceId } from './compute-owners'
import { createAppContainer } from '../../src/bootstrap/services'
import type { Database } from '../../src/db'
import { signAccessToken } from '../../src/lib/jwt'
import { createCredentialMiddleware } from '../../src/middleware/auth.middleware'

export function deviceToken(userId: string) {
  return signAccessToken({ userId, sessionId: deviceId(userId) })
}

export function withDevices(db: Database, handler: Hono) {
  const api = new Hono()
  api.use('*', createCredentialMiddleware(createAppContainer(db)))
  return api.route('/', handler)
}
