import { verifiedAddress } from '../services/mailbox.service'
import { and, eq, desc, gt, isNull, sql } from 'drizzle-orm'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import type { Database } from '../../../db'
import {
  accountProfiles,
  accountBrowserSessions as browser,
  userSessions,
} from '../../../db/schema'
import {
  type AccountSite,
  expireAccountCookie,
  sameAccountSite,
  setAccountCookie,
} from '../../../middleware/platform-account'
import { createRateLimitMiddleware } from '../../../middleware/rate-limit.middleware'
import type { AuthService } from '../services/auth.service'
import { cloudGrants } from '../../compute/services/cloud-grants'
import {
  accountHandle,
  accountProfile,
  accountProfilePatch,
  creatorProfile,
  InvalidAvatar,
  patchProfile,
  revokeAccount,
} from '../services/platform-account.service'
import { loginSchema, registerSchema } from '../validation/auth.schema'

const emailLogin = loginSchema.extend({ rememberMe: z.boolean().optional() }).strict()
const emailRegister = registerSchema
  .omit({ displayName: true })
  .extend({
    name: z.string().trim().min(1).max(64),
    rememberMe: z.boolean().optional(),
  })
  .strict()
const id = z.string().uuid()
type IdentityService = Pick<AuthService, 'authenticate' | 'registerAccount'>
const invalid = (c: Context) => c.json({ code: 'INVALID_REQUEST' }, 400)
const denied = (c: Context) => c.json({ code: 'AUTHENTICATION_REQUIRED' }, 401)
const missing = (c: Context) => c.json({ code: 'NOT_FOUND' }, 404)
const statusOf = (e: unknown) =>
  e && typeof e === 'object' && 'status' in e ? e.status : undefined

// Account endpoints share the client contract with the Studio shell. Neither
// a second login database nor a public bearer token is needed by the shell.
export function createPlatformAccountHandler(
  db: Database,
  site: AccountSite,
  auth: IdentityService,
  disconnect: (sessionId: string) => void,
  permissions = cloudGrants().permissions,
) {
  const h = new Hono()
  const limit = createRateLimitMiddleware({ namespace: 'auth-entry', windowMs: 60000, limit: 20 })
  const guard = async (c: Context, next: () => Promise<void>) => {
    c.header('Cache-Control', 'private, no-store')
    if (c.req.header('authorization') !== undefined) return denied(c)
    if (!sameAccountSite(c, site)) return c.json({ code: 'UNTRUSTED_ORIGIN' }, 403)
    if (
      c.req.method === 'POST' &&
      c.req.path !== '/api/auth/sign-out' &&
      c.req.header('content-type')?.split(';')[0]?.trim() !== 'application/json'
    )
      return c.json({ code: 'INVALID_CONTENT_TYPE' }, 415)
    await next()
  }
  const credentials = bodyLimit({ maxSize: 32768 })
  async function connected(
    c: Context,
    user: { id: string; email: string; passwordHash: string },
    persistent?: boolean,
  ) {
    const opened = await setAccountCookie(
      c,
      db,
      site,
      { id: user.id, passwordHash: user.passwordHash, device: device(c) },
      persistent,
    )
    if (!opened) return denied(c)
    const profile = await accountProfile(db, opened.userId)
    if (!profile) return denied(c)
    return c.json({
      user: {
        id: profile.id,
        name: profile.name,
        email: user.email,
        emailVerified: !!(await verifiedAddress(db, profile.id)),
        image: profile.avatarUrl,
        createdAt: new Date(profile.createdAt * 1000),
        updatedAt: new Date(profile.updatedAt * 1000),
      },
    })
  }
  const device = (c: Context) => ({
    userAgent: c.req.header('user-agent')?.slice(0, 512),
    deviceName: site.host.slice(0, 128),
  })
  h.post('/api/auth/sign-up/email', guard, limit, credentials, async (c) => {
    const body = emailRegister.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return invalid(c)
    const { name, rememberMe, ...input } = body.data
    try {
      return await connected(
        c,
        await auth.registerAccount({ ...input, displayName: name }),
        rememberMe,
      )
    } catch (e) {
      if (statusOf(e) === 400) return c.json({ code: 'INVALID_INVITE_CODE' }, 400)
      if (statusOf(e) === 409) return c.json({ code: 'USER_ALREADY_EXISTS' }, 409)
      throw e
    }
  })
  h.post('/api/auth/sign-in/email', guard, limit, credentials, async (c) => {
    const body = emailLogin.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return invalid(c)
    const { rememberMe, ...input } = body.data
    try {
      return await connected(c, await auth.authenticate(input), rememberMe)
    } catch (e) {
      if (statusOf(e) === 401) return c.json({ code: 'INVALID_EMAIL_OR_PASSWORD' }, 401)
      throw e
    }
  })
  h.post('/api/auth/sign-out', guard, async (c) => {
    const current = c.get('platformAccount')
    if (current && (await revokeAccount(db, current.userId, current.sessionId)))
      disconnect(current.sessionId)
    expireAccountCookie(c, site)
    return c.json({ success: true })
  })
  h.get('/api/v1/session', guard, async (c) => {
    const current = c.get('platformAccount')
    const user = current && (await accountProfile(db, current.userId))
    return c.json(
      current && user
        ? {
            user,
            expiresAt: current.expiresAt.getTime() / 1000,
            emailVerified: !!(await verifiedAddress(db, current.userId)),
          }
        : null,
    )
  })
  h.get('/api/v1/me', guard, async (c) => {
    const current = c.get('platformAccount')
    if (!current) return denied(c)
    const user = await accountProfile(db, current.userId)
    return user ? c.json(user) : denied(c)
  })
  h.get('/api/v1/me/permissions', guard, async (c) => {
    const current = c.get('platformAccount')
    if (!current) return denied(c)
    const [profile] = await db
      .select({ role: accountProfiles.role })
      .from(accountProfiles)
      .where(eq(accountProfiles.userId, current.userId))
    if (!profile) return denied(c)
    return c.json({ ...profile, ...(await permissions(db, current.userId)) })
  })
  h.patch('/api/v1/me', guard, credentials, async (c) => {
    const current = c.get('platformAccount')
    if (!current) return denied(c)
    const patch = accountProfilePatch.safeParse(await c.req.json().catch(() => null))
    if (!patch.success) return invalid(c)
    try {
      const user = await patchProfile(db, current.userId, patch.data)
      return user ? c.json(user) : denied(c)
    } catch (e) {
      if (e instanceof InvalidAvatar) return invalid(c)
      const cause = e && typeof e === 'object' && 'cause' in e ? e.cause : e
      if (cause && typeof cause === 'object' && 'code' in cause && cause.code === '23505')
        return c.json({ code: 'HANDLE_TAKEN' }, 409)
      throw e
    }
  })
  h.get('/api/v1/creators/by-handle/:handle', guard, async (c) => {
    const handle = accountHandle.safeParse(c.req.param('handle'))
    const user =
      handle.success && (await creatorProfile(db, eq(accountProfiles.handle, handle.data)))
    return user ? c.json(user) : missing(c)
  })
  h.get('/api/v1/creators/:id', guard, async (c) => {
    const key = id.safeParse(c.req.param('id'))
    const user = key.success && (await accountProfile(db, key.data))
    return user ? c.json(user) : missing(c)
  })
  h.get('/api/v1/sessions', guard, async (c) => {
    const current = c.get('platformAccount')
    if (!current) return denied(c)
    const expiry = sql`greatest(${browser.expiresAt},${userSessions.credentialExpiresAt})`
    const rows = await db
      .select({
        id: userSessions.id,
        createdAt: userSessions.createdAt,
        expiresAt: expiry.mapWith(browser.expiresAt),
        userAgent: userSessions.userAgent,
      })
      .from(userSessions)
      .leftJoin(browser, eq(browser.sessionId, userSessions.id))
      .where(
        and(
          eq(userSessions.userId, current.userId),
          isNull(userSessions.revokedAt),
          gt(expiry, sql`clock_timestamp()`),
        ),
      )
      .orderBy(desc(userSessions.createdAt), desc(userSessions.id))
    return c.json({
      items: rows.map((r) => ({
        ...r,
        createdAt: r.createdAt.getTime() / 1000,
        expiresAt: r.expiresAt.getTime() / 1000,
        current: r.id === current.sessionId,
      })),
    })
  })
  h.delete('/api/v1/sessions/:id', guard, async (c) => {
    const current = c.get('platformAccount')
    if (!current) return denied(c)
    const key = id.safeParse(c.req.param('id'))
    if (!key.success || !(await revokeAccount(db, current.userId, key.data))) return missing(c)
    if (key.data === current.sessionId) expireAccountCookie(c, site)
    disconnect(key.data)
    return c.body(null, 204)
  })
  return h
}
