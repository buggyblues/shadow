import { SignInChallenges } from '../services/signin-challenges'
import { randomInt } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { setCookie } from 'hono/cookie'
import { z } from 'zod'
import type { Database } from '../../../db'
import { oauthAccounts } from '../../../db/schema'
import {
  type AccountSite,
  accountSite,
  readAccountCookie,
  sameAccountSite,
  setAccountCookie,
} from '../../../middleware/platform-account'
import { createRateLimitMiddleware } from '../../../middleware/rate-limit.middleware'
import type { AuthService } from '../../identity/services/auth.service'
import { resolveAccount } from '../../identity/services/platform-account.service'
import {
  AccountConflict,
  configuredProviders,
  digest,
  type ExternalProfile,
  OAuthClients,
  opaque,
  type Provider,
  providerName,
  resolveExternalAccount,
} from '../services/platform-federation'

const startSchema = z
  .object({
    provider: providerName,
    desktop: z.boolean().optional(),
    link: z.boolean().optional(),
    returnTo: z.string().max(2048).optional(),
  })
  .strict()
const finishSchema = z
  .object({ proof: z.string().regex(/^(?:[A-Za-z0-9_-]{43}|[0-9]{8})$/) })
  .strict()
const relaySchema = z
  .object({
    code: z
      .string()
      .regex(/^[A-Za-z0-9_-]{43}$/)
      .optional(),
  })
  .strict()

export function accountSites(
  primary: AccountSite,
  aliases = process.env.SHADOW_ACCOUNT_ALIASES || '',
) {
  const sites = new Map([[primary.host, primary]])
  for (const item of aliases
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)) {
    const site = accountSite(item)
    if (!site || site.secure !== primary.secure || sites.has(site.host))
      throw Error('Invalid account alias')
    sites.set(site.host, site)
  }
  return sites
}
export function loginDestination(path: string | undefined, site: AccountSite) {
  const fallback = '/community/portfolio'
  try {
    if (!path?.startsWith('/') || path.startsWith('//') || /[\\\r\n]/.test(path)) return fallback
    const u = new URL(path, site.origin)
    if (
      u.origin !== site.origin ||
      !/^\/(?:studio|community)\//.test(u.pathname) ||
      /^\/community\/(?:sign-in|oauth)(?:\/|$)/.test(u.pathname)
    )
      return fallback
    return u.pathname + u.search + u.hash
  } catch {
    return fallback
  }
}

type Intent = {
  site: AccountSite
  provider: Provider
  initiator: string
  state: string
  verifier: string
  destination: string
  device?: string
  desktop: boolean
  expires: number
  attempts: number
  phase: 'issued' | 'authorizing' | 'ready'
  browser?: string
  profile?: ExternalProfile
  proof?: string
  deviceCode?: string
}
type Pass = { raw: string; source: string; target: string; expires: number }
function transient(site: AccountSite, key: string) {
  return (site.secure ? '__Host-' : '') + 'ninoid-' + key
}
function remember(c: Context, site: AccountSite, key: string, value: string) {
  setCookie(c, transient(site, key), value, {
    path: '/',
    secure: site.secure,
    sameSite: 'Lax',
    httpOnly: true,
    maxAge: value ? 600 : 0,
  })
}
function read(c: Context, site: AccountSite, key: string) {
  const prefix = transient(site, key) + '='
  const fields = (c.req.header('cookie') || '')
    .split(';')
    .map((value) => value.trim())
    .filter((value) => value.startsWith(prefix))
  return fields.length === 1 ? fields[0]!.slice(prefix.length) : ''
}
const invalid = (c: Context) => c.json({ code: 'INVALID_FLOW' }, 400)
const denied = (c: Context) => c.json({ code: 'UNTRUSTED_ORIGIN' }, 403)
const busy = (c: Context) => c.json({ code: 'BUSY' }, 429)
const session = (c: Context, site: AccountSite) =>
  readAccountCookie(c.req.header('cookie'), site.name)

export function createFederationHandler(
  db: Database,
  primary: AccountSite,
  provision: AuthService['provision'],
  sites = accountSites(primary),
  clients = new OAuthClients(primary.origin, configuredProviders()),
  now = Date.now,
) {
  const router = new Hono()
  const intents = new SignInChallenges<Intent>(db, 'federation', primary.origin, now)
  const passes = new SignInChallenges<Pass>(db, 'relay', primary.origin, now)
  const validSite = (item: Intent) => sites.get(item.site.host)?.origin === item.site.origin
  const limit = createRateLimitMiddleware({ namespace: 'ninoid-login', windowMs: 60000, limit: 30 })
  const relayLimit = createRateLimitMiddleware({
    namespace: 'ninoid-relay',
    windowMs: 60000,
    limit: 180,
  })
  function current(c: Context) {
    return sites.get((c.req.header('host') ?? new URL(c.req.url).host).toLowerCase())
  }
  const allowed = async (c: Context, next: () => Promise<void>) => {
    c.header('Cache-Control', 'private, no-store')
    c.header('Referrer-Policy', 'no-referrer')
    c.header('X-Content-Type-Options', 'nosniff')
    const site = current(c)
    if (!site || c.req.header('authorization') !== undefined) return denied(c)
    if (
      c.req.method === 'POST' &&
      c.req.header('content-type')?.split(';')[0]?.trim() !== 'application/json'
    )
      return invalid(c)
    await next()
  }
  const body = bodyLimit({ maxSize: 8192 })
  router.get('/methods', allowed, async (c) => {
    const site = current(c)!
    if (!sameAccountSite(c, site)) return denied(c)
    const raw = session(c, site),
      account = raw && (await resolveAccount(db, raw))
    const linked = account
      ? await db
          .select({ name: oauthAccounts.provider })
          .from(oauthAccounts)
          .where(eq(oauthAccounts.userId, account.userId))
      : []
    return c.json({
      issuer: primary.origin,
      providers: providerName.options.filter((p) => clients.keys[p]),
      linked: linked.map((row) => row.name).filter((p) => providerName.safeParse(p).success),
    })
  })
  router.post('/federation/start', allowed, limit, body, async (c) => {
    const site = current(c)!
    if (!sameAccountSite(c, site)) return denied(c)
    const input = startSchema.safeParse(await c.req.json().catch(() => null))
    if (!input.success || !clients.keys[input.data.provider]) return invalid(c)
    const raw = session(c, site),
      account = raw && (await resolveAccount(db, raw))
    if (!!input.data.link !== !!account) return denied(c)
    const id = opaque(),
      key = opaque()
    const { provider, desktop, returnTo } = input.data
    const issued = await intents.issue(id, {
      site,
      provider,
      desktop: !!desktop,
      destination: loginDestination(returnTo, site),
      initiator: digest(key),
      phase: 'issued',
      state: opaque(),
      verifier: opaque(),
      device: account ? account.sessionId : undefined,
      attempts: 0,
      expires: now() + 600000,
    })
    if (!issued) return busy(c)
    remember(c, site, 'intent', id + '.' + key)
    return c.json({ url: primary.origin + '/api/auth/federation/launch/' + id })
  })
  router.get('/federation/launch/:id', allowed, limit, async (c) => {
    const id = c.req.param('id')
    const secret = opaque()
    const failed = () => c.redirect('/community/oauth/error', 303)
    if (!id || current(c)!.origin !== primary.origin) return failed()
    const item = await intents.change<Intent>(id, (row) => {
      if (row.phase !== 'issued' || !validSite(row) || !clients.keys[row.provider]) return
      return { value: row, next: { ...row, phase: 'authorizing', browser: digest(secret) } }
    })
    if (!item) return failed()
    remember(c, primary, 'provider', id + '.' + secret)
    return c.redirect(clients.authorize(item), 303)
  })
  router.get('/callback/:provider', allowed, limit, async (c) => {
    const [id = '', secret = ''] = read(c, primary, 'provider').split('.')
    const failed = () => c.redirect('/community/oauth/error', 303)
    if (current(c)!.origin !== primary.origin) return failed()
    const item = await intents.take(
      id,
      (row) =>
        validSite(row) &&
        row.phase === 'authorizing' &&
        row.provider === c.req.param('provider') &&
        row.browser === digest(secret) &&
        row.state === c.req.query('state'),
    )
    if (!item) return failed()
    const code = c.req.query('code')
    if (!code || code.length > 4096 || c.req.query('error')) {
      return failed()
    }
    try {
      item.profile = await clients.exchange(item, code)
      if (item.expires <= now()) throw Error('Expired')
      item.expires = now() + 120000
      item.phase = 'ready'
      if (item.desktop) {
        item.deviceCode = randomInt(100000000).toString().padStart(8, '0')
        item.proof = digest(item.deviceCode)
        if (!(await intents.issue(id, item))) return failed()
        return c.redirect('/community/oauth/device', 303)
      }
      remember(c, primary, 'provider', '')
      const proof = opaque()
      item.proof = digest(proof)
      if (!(await intents.issue(id, item))) return failed()
      // No OAuth/session token in a URL. Only the original browser possesses
      // the complementary HttpOnly secret, never sent through the provider.
      return c.redirect(item.site.origin + '/community/oauth/complete#' + proof, 303)
    } catch {
      return failed()
    }
  })
  router.get('/federation/device', allowed, async (c) => {
    const [id = '', secret = ''] = read(c, primary, 'provider').split('.')
    const item = await intents.read(id)
    if (
      !sameAccountSite(c, primary) ||
      !item?.desktop ||
      item.phase !== 'ready' ||
      item.browser !== digest(secret) ||
      !item.deviceCode
    )
      return invalid(c)
    return c.json({ code: item.deviceCode })
  })
  router.post('/federation/finish', allowed, limit, body, async (c) => {
    const site = current(c)!
    if (!sameAccountSite(c, site)) return denied(c)
    const input = finishSchema.safeParse(await c.req.json().catch(() => null))
    const [id = '', secret = ''] = read(c, site, 'intent').split('.')
    if (!input.success) return invalid(c)
    const item = await intents.change<Intent | null>(id, (row) => {
      if (
        row.site.origin !== site.origin ||
        row.phase !== 'ready' ||
        !row.profile ||
        row.initiator !== digest(secret)
      )
        return
      if (row.proof === digest(input.data.proof)) return { value: row }
      row.attempts++
      return { value: null, next: row.attempts < 5 ? row : undefined }
    })
    if (!item?.profile) return invalid(c)
    remember(c, site, 'intent', '')
    const raw = session(c, site),
      account = raw ? await resolveAccount(db, raw) : undefined
    if (account?.sessionId !== item.device) return denied(c)
    try {
      const user = await resolveExternalAccount(db, item.profile, account, provision)
      if (!account) {
        const device = {
          deviceName: site.host.slice(0, 128),
          userAgent: c.req.header('user-agent')?.slice(0, 512),
        }
        if (!(await setAccountCookie(c, db, site, { id: user.id, device }))) return invalid(c)
      }
      return c.json({ returnTo: item.destination, linked: !!account })
    } catch (error) {
      if (error instanceof AccountConflict) return c.json({ code: 'ACCOUNT_LINK_REQUIRED' }, 409)
      throw error
    }
  })

  // Relay via credentialed, exact-origin JSON requests. There is no Domain
  // cookie, auth token in script or grant carried in a navigation URL.
  function relaySites(c: Context) {
    const site = current(c)
    const origin = c.req.header('origin'),
      fetchSite = c.req.header('sec-fetch-site')
    if (!site || !origin || (fetchSite && fetchSite !== 'same-site' && fetchSite !== 'same-origin'))
      return
    const peer = [...sites.values()].find((entry) => entry.origin === origin)
    if (!peer || peer.origin === primary.origin) return
    if (site.origin !== primary.origin && site.origin !== peer.origin) return
    if (site.origin === primary.origin) {
      c.header('Vary', 'Origin')
      c.header('Access-Control-Allow-Origin', peer.origin)
      c.header('Access-Control-Allow-Credentials', 'true')
    }
    return { site, other: site.origin === primary.origin ? peer : primary }
  }
  router.options('/relay', allowed, (c) => {
    if (!relaySites(c) || c.req.header('access-control-request-method') !== 'POST') return denied(c)
    c.header('Access-Control-Allow-Methods', 'POST')
    c.header('Access-Control-Allow-Headers', 'Content-Type')
    c.header('Access-Control-Max-Age', '300')
    return c.body(null, 204)
  })
  router.post('/relay', allowed, relayLimit, body, async (c) => {
    const pair = relaySites(c)
    if (!pair) return denied(c)
    const payload = relaySchema.safeParse(await c.req.json().catch(() => null))
    if (!payload.success) return invalid(c)
    const { site, other } = pair
    if (!payload.data.code) {
      const raw = session(c, site)
      if (!raw || !(await resolveAccount(db, raw))) return c.json({ code: null })
      const code = opaque()
      const issued = await passes.issue(code, {
        raw,
        source: site.origin,
        target: other.origin,
        expires: now() + 15000,
      })
      if (!issued) return busy(c)
      return c.json({ code })
    }
    const pass = await passes.take(
      payload.data.code,
      (row) => row.source === other.origin && row.target === site.origin,
    )
    if (!pass) return invalid(c)
    const account = await resolveAccount(db, pass.raw)
    if (!account) return invalid(c)
    setCookie(c, site.name, pass.raw, {
      path: '/',
      secure: site.secure,
      httpOnly: true,
      sameSite: 'Lax',
      expires: account.expiresAt,
    })
    return c.json({ ok: true })
  })
  return router
}
