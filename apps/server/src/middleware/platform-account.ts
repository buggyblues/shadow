import type { Context, MiddlewareHandler } from 'hono'
import { deleteCookie, setCookie } from 'hono/cookie'
import type { Database } from '../db'
import { actorFromAuthenticatedUser } from '../security/actor'
import {
  type AccountSession,
  openAccount,
  resolveAccount,
} from '../modules/identity/services/platform-account.service'

declare module 'hono' {
  interface ContextVariableMap {
    platformAccount?: AccountSession
  }
}

export function accountSite(value = process.env.SHADOW_ACCOUNT_ORIGIN) {
  if (!value) return
  const target = new URL(value)
  const secure = target.protocol === 'https:'
  if (
    value !== target.origin ||
    (!secure &&
      !(
        target.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
      ))
  )
    throw Error('Set SHADOW_ACCOUNT_ORIGIN to one exact HTTPS origin or HTTP loopback')
  // Ninoid Desktop invalidates warm project views and pending IPC on
  // session-token cookie changes. Do not rename this independently.
  return {
    origin: target.origin,
    host: target.host,
    secure,
    name: secure ? '__Host-shadow-session-token' : 'shadow-session-token-local',
  }
}
export type AccountSite = NonNullable<ReturnType<typeof accountSite>>

// Use the same framing for HTTP, Socket.IO and the creative service. Never
// select the first or last of two credentials with the same cookie name.
export function readAccountCookie(header: string | undefined, name: string) {
  const prefix = name + '='
  const matches = header
    ?.split(';')
    .map((s) => s.trim())
    .filter((s) => s.startsWith(prefix))
  if (matches?.length !== 1) return
  const raw = matches[0]!.slice(prefix.length)
  if (/^acc_[a-zA-Z0-9_-]{43}$/.test(raw)) return raw
}

export function sameAccountSite(c: Context, site: AccountSite) {
  const host = (c.req.header('host') ?? new URL(c.req.url).host).toLowerCase()
  const origin = c.req.header('origin')
  const fetchSite = c.req.header('sec-fetch-site')
  if (host !== site.host || (origin !== undefined && origin !== site.origin)) return false
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return false
  return ['GET', 'HEAD'].includes(c.req.method) || origin === site.origin
}
export function expireAccountCookie(c: Context, site: AccountSite) {
  deleteCookie(c, site.name, { path: '/', secure: site.secure, httpOnly: true, sameSite: 'Lax' })
}
export async function setAccountCookie(
  c: Context,
  db: Database,
  site: AccountSite,
  token: Parameters<typeof openAccount>[1],
  persistent = true,
) {
  const registered = await openAccount(db, token, persistent)
  if (!registered) return
  setCookie(c, site.name, registered.raw, {
    secure: site.secure,
    path: '/',
    httpOnly: true,
    sameSite: 'Lax',
    ...(persistent ? { expires: registered.expiresAt } : {}),
  })
  c.header('Cache-Control', 'private, no-store')
  return registered
}

export function platformAccounts(db: Database, site: AccountSite): MiddlewareHandler {
  return async (c, next) => {
    const path = c.req.path
    // Only the full API resolves explicit credentials. An invalid header must
    // never fall through to a first-party cookie or expose session state here.
    if (c.req.header('authorization') !== undefined) return next()
    // This list selects paths eligible for a first-party session. It does not mount
    // routes or grant resource access. Each handler still enforces its own policy.
    if (
      !/^\/api\/(?:v1\/|auth\/(?:sign-out|get-session|me|sessions|web-session)(?:\/|$)|cloud\/(?:computers|projects|sandbox-workspaces|sandbox-jobs|hostings)(?:\/|$)|(?:channels|servers|messages|dms|friends|channel-join-requests)(?:\/|$))/.test(
        path,
      )
    )
      return next()
    const value = readAccountCookie(c.req.header('cookie'), site.name)
    if (!value) return next()
    c.header('Cache-Control', 'private, no-store')
    if (!sameAccountSite(c, site))
      return c.json({ error: 'untrusted_origin', code: 'UNTRUSTED_ORIGIN' }, 403)
    const account = await resolveAccount(db, value)
    if (account) {
      c.set('platformAccount', account)
      const actor = {
        userId: account.userId,
        sessionId: account.sessionId,
        username: account.username,
        email: account.email,
        typ: 'access' as const,
        tokenKind: 'account' as const,
      }
      c.set('user', actor)
      c.set('actor', actorFromAuthenticatedUser(actor))
    } else expireAccountCookie(c, site)
    await next()
  }
}
