import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import { z } from 'zod'
import type { AccountSession } from '../../identity/services/platform-account.service'

type Principal = Pick<AccountSession, 'userId' | 'sessionId'>
type Scope = 'all' | 'unread' | 'watermark'
export const inboxToken = z
  .string()
  .min(39)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/)

// Per-recipient delivery positions stay opaque. A capability
// is scoped to one live browser session, one operation and one filter.
function key(principal: Principal, scope: Scope) {
  const secret = process.env.JWT_SECRET
  if (!secret) throw Error('Missing account credential configuration')
  return createHmac('sha256', secret)
    .update(
      JSON.stringify([
        'shadow.notification-center.v1',
        principal.userId,
        principal.sessionId,
        scope,
      ]),
    )
    .digest()
}
export function sealInboxToken(principal: Principal, scope: Scope, value: string) {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key(principal, scope), nonce)
  const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  return Buffer.concat([nonce, cipher.getAuthTag(), data]).toString('base64url')
}
export function openInboxToken(principal: Principal, scope: Scope, token: string) {
  if (!inboxToken.safeParse(token).success) return
  const data = Buffer.from(token, 'base64url')
  if (data.toString('base64url') !== token) return
  try {
    const cipher = createDecipheriv('aes-256-gcm', key(principal, scope), data.subarray(0, 12))
    cipher.setAuthTag(data.subarray(12, 28))
    const position = Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString(
      'utf8',
    )
    if (/^[1-9][0-9]{0,18}$/.test(position)) return position
  } catch {
    return
  }
}
