import { createHash, randomBytes } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import type { Database } from '../../../db'
import { computerApps as apps, appVisits } from '../../../db/schema'
import type { ComputerApplication } from '../../../db/schema/computer-apps'
import { customDomain } from '../../../lib/application-contract'
import { AppProblem, appId } from '../../../lib/computer-apps'
import { type AppRuntime, appOrigin, defaultHost } from './computer-app-runtime'
import type { AccountSession } from '../../identity/services/platform-account.service'

type Store = Pick<Database, 'execute' | 'select'>
// Request routing never needs a release, source file, or credential envelope.
const routeFields = {
  id: apps.id,
  userId: apps.userId,
  computerId: apps.computerId,
  accessEpoch: apps.accessEpoch,
  audience: apps.audience,
  projectKey: apps.projectKey,
  alias: apps.alias,
  verifiedUntil: apps.verifiedUntil,
}
type Route = Pick<ComputerApplication, keyof typeof routeFields>
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const token = () => randomBytes(32).toString('base64url')
const valid = /^[a-zA-Z0-9_-]{43}$/
const note = (status = 404) =>
  new Response(null, { status, headers: { 'cache-control': 'no-store' } })
const serving = sql`(phase='online' or (phase='publishing' and pending->>'serving'='true'))`

// Revalidate live sessions and membership on every request. A successful exchange
// is never an offline copy of the owner's permissions.
async function allowed(db: Store, app: Route, actor: string, session: string) {
  const [live] = await db.execute(
    sql`select 1 from platform_account_sessions where id=${session} and actor_id=${actor} and expires_at>clock_timestamp()`,
  )
  if (!live) return false
  if (actor === app.userId) return true
  if (app.audience !== 'project' || !app.projectKey) return false
  const [grant] = await db.execute(sql`select 1 from project_computers c
 join studio_service_access_v1 owner on owner.actor_id=c.user_id::text and owner.project_key=c.project_key
 join studio_service_access_v1 member on member.actor_id=${actor} and member.project_key=c.project_key
 join cloud_computers pc on pc.id=c.computer_id and pc.user_id=c.user_id and pc.destroyed_at is null
 where c.user_id=${app.userId}::uuid and c.computer_id=${app.computerId}::uuid and c.project_key=${app.projectKey}`)
  return !!grant
}

export async function openComputerApp(
  db: Database,
  runtime: AppRuntime,
  enabled: (user: string) => boolean,
  id: string,
  account: Pick<AccountSession, 'sessionId' | 'userId'>,
  mode: 'navigation' | 'isolated' = 'navigation',
) {
  if (!appId.safeParse(id).success) return note()
  const [app] = await db
    .select(routeFields)
    .from(apps)
    .where(and(eq(apps.id, id), serving))
  if (!app || !enabled(app.userId) || !runtime.enabled(app.userId)) return note()
  const origin = appOrigin(runtime, app)
  // The desktop shell owns an account session. The isolated window only
  // receives this short-lived, single-use capability for the resolved host.
  const launch = (ticket: string | null) =>
    Response.json(
      { origin, ticket },
      {
        headers: {
          'cache-control': 'private, no-store',
          'referrer-policy': 'no-referrer',
          'x-content-type-options': 'nosniff',
        },
      },
    )
  if (app.audience === 'public' && mode === 'isolated') return launch(null)
  if (app.audience === 'public')
    return new Response(null, {
      status: 303,
      headers: { location: origin, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
    })
  if (!(await allowed(db, app, account.userId, account.sessionId))) return note()
  const secret = token()
  await db.insert(appVisits).values({
    digest: digest(secret),
    appId: id,
    actorId: account.userId,
    sessionId: account.sessionId,
    host: new URL(origin).host,
    epoch: app.accessEpoch,
    expiresAt: new Date(Date.now() + 30000),
  })
  if (mode === 'isolated') return launch(secret)
  const nonce = token()
  // A single POST, never a reusable token in a URL, referer or browser history.
  return new Response(
    `<!doctype html><meta charset="utf-8"><form method="post" action="${origin}/_ninoid/open"><input type="hidden" name="ticket" value="${secret}"><noscript><button>Open</button></noscript></form><script nonce="${nonce}">document.forms[0].submit()</script>`,
    {
      headers: {
        'cache-control': 'no-store',
        'content-type': 'text/html;charset=utf-8',
        'referrer-policy': 'no-referrer',
        'cross-origin-opener-policy': 'same-origin',
        'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; form-action ${origin}; base-uri 'none'; frame-ancestors 'none'`,
      },
    },
  )
}

async function requestBody(request: Request, limit: number) {
  const reader = request.body?.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  if (!reader) return Buffer.alloc(0)
  // A stalled upload must not reserve a concurrency slot indefinitely.
  let expired = false
  const cancel = () => {
    void reader.cancel().catch(() => {})
  }
  const timer = setTimeout(() => {
    expired = true
    cancel()
  }, 8000)
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (expired) throw new BodyTimeout()
      if (done) break
      length += value.byteLength
      if (length > limit) {
        cancel()
        return null
      }
      chunks.push(value)
    }
    return Buffer.concat(chunks)
  } finally {
    clearTimeout(timer)
    reader.releaseLock()
  }
}
class BodyTimeout extends Error {}

async function exchange(
  db: Database,
  app: Route,
  request: Request,
  host: string,
  secure: boolean,
  cookie: string,
) {
  if (
    request.method !== 'POST' ||
    !request.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded')
  )
    return note()
  const form = await requestBody(request, 256)
  const code = form && new URLSearchParams(form.toString()).get('ticket')
  if (!code || !valid.test(code)) return note()
  const session = token()
  const [grant] = await db
    .update(appVisits)
    .set({ digest: digest(session), exchanged: true, expiresAt: new Date(Date.now() + 1800000) })
    .where(
      and(
        eq(appVisits.appId, app.id),
        eq(appVisits.host, host),
        eq(appVisits.epoch, app.accessEpoch),
        eq(appVisits.digest, digest(code)),
        eq(appVisits.exchanged, false),
        sql`expires_at>clock_timestamp()`,
      ),
    )
    .returning()
  if (!grant || !(await allowed(db, app, grant.actorId, grant.sessionId))) return note()
  return new Response(null, {
    status: 303,
    headers: {
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      location: '/',
      'set-cookie':
        cookie +
        '=' +
        session +
        '; HttpOnly; Path=/; SameSite=Lax; Max-Age=1800' +
        (secure ? '; Secure' : ''),
    },
  })
}

async function permitted(db: Database, app: Route, host: string, cookie: string, request: Request) {
  if (app.audience === 'public') return true
  const values =
    request.headers
      .get('cookie')
      ?.split(';')
      .map((v) => v.trim())
      .filter((v) => v.startsWith(cookie + '=')) ?? []
  const proof = values.length === 1 ? values[0]?.slice(cookie.length + 1) : null
  if (!proof || !valid.test(proof)) return false
  const [visit] = await db
    .select()
    .from(appVisits)
    .where(
      and(
        eq(appVisits.digest, digest(proof)),
        eq(appVisits.appId, app.id),
        eq(appVisits.epoch, app.accessEpoch),
        eq(appVisits.host, host),
        eq(appVisits.exchanged, true),
        sql`expires_at>clock_timestamp()`,
      ),
    )
  if (!visit) return false
  if (await allowed(db, app, visit.actorId, visit.sessionId)) return true
  // An observed revocation retires the visit. Rejoining needs a new launch.
  await db.delete(appVisits).where(eq(appVisits.digest, visit.digest))
  return false
}

// Dedicated application origins only. Never send account credentials, cookies,
// request headers, caller-selected upstream hosts or signed proofs into a guest.
export function appEdge(db: Database, runtime: AppRuntime, enabled: (user: string) => boolean) {
  const inflight = new Map<string, number>()
  let total = 0
  // Bounded categories only. Never log raw URLs, application data or credentials.
  const warned = new Map<string, number>()
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    const host = (request.headers.get('host') ?? url.host).toLowerCase()
    const name = host.split(':')[0] ?? ''
    if (!/^[a-z0-9.-]{1,253}$/.test(name)) return note()
    const origin = runtime.origin(name)
    if (!URL.canParse(origin) || new URL(origin).host !== host) return note()
    const id = name.slice(4, 40)
    const managed = appId.safeParse(id).success && name === defaultHost(runtime, id)
    if (!managed)
      try {
        if (customDomain(name, runtime.zone) !== name) return note()
      } catch {
        return note()
      }
    const secure = origin.startsWith('https:')
    const cookie = secure ? '__Host-ninoid-visit' : 'ninoid-local-visit'
    const target = managed
      ? eq(apps.id, id)
      : and(eq(apps.alias, name), sql`verified_until>clock_timestamp()`)
    const route = async () => {
      const [row] = await db.select(routeFields).from(apps).where(and(serving, target))
      if (row && enabled(row.userId) && runtime.enabled(row.userId)) return row
    }
    try {
      const app = await route()
      if (!app) return note()
      if (url.pathname.startsWith('/_ninoid/'))
        return url.pathname === '/_ninoid/open'
          ? await exchange(db, app, request, host, secure, cookie)
          : note()
      const write = !['GET', 'HEAD'].includes(request.method)
      if (
        write &&
        (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method) ||
          (request.headers.get('origin') !== origin &&
            (app.audience !== 'public' || request.headers.has('origin'))))
      )
        return note(403)
      if (
        !write &&
        app.audience !== 'public' &&
        request.headers.get('sec-fetch-site') !== 'same-origin' &&
        request.headers.has('sec-fetch-site') &&
        !['navigate', 'none'].includes(request.headers.get('sec-fetch-mode') ?? '')
      )
        return note(403)
      if (!(await permitted(db, app, host, cookie, request))) return note()
      const current = inflight.get(app.id) ?? 0
      if (current >= 8 || total >= 32) return note(429)
      inflight.set(app.id, current + 1)
      total++
      try {
        const body = await requestBody(request, 96 * 1024)
        if (!body) return note(413)
        const type =
          request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ||
          'application/octet-stream'
        if (
          write &&
          ![
            'application/json',
            'text/plain',
            'application/octet-stream',
            'application/x-www-form-urlencoded',
          ].includes(type)
        )
          return note(415)
        const currentRoute = await route()
        if (
          !currentRoute ||
          currentRoute.id !== app.id ||
          currentRoute.accessEpoch !== app.accessEpoch ||
          !(await permitted(db, currentRoute, host, cookie, request))
        )
          return note()
        const result = await runtime.call(app.userId, app.id, 'request', {
          path: url.pathname + url.search,
          method: request.method,
          data: body.toString('base64'),
          contentType: write ? type : 'application/octet-stream',
        })
        const live = await route()
        if (
          !live ||
          live.id !== app.id ||
          live.accessEpoch !== app.accessEpoch ||
          !(await permitted(db, live, host, cookie, request))
        )
          return note()
        if (
          !result.status ||
          result.status < 200 ||
          result.status > 599 ||
          typeof result.data !== 'string'
        )
          return note(502)
        const headers = new Headers({
          'content-type': result.contentType ?? 'application/octet-stream',
          'cache-control': 'private,no-store',
          'x-ninoid-version': String(result.version),
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
          'cross-origin-opener-policy': 'same-origin',
          'cross-origin-resource-policy': 'same-origin',
          'permissions-policy':
            'camera=(), microphone=(), geolocation=(), usb=(), payment=(), display-capture=()',
          'content-security-policy':
            "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; object-src 'none'; worker-src 'none'; base-uri 'none'",
        })
        return new Response(
          request.method === 'HEAD' || [204, 205, 304].includes(result.status)
            ? null
            : new Uint8Array(Buffer.from(result.data, 'base64')),
          { status: result.status, headers },
        )
      } finally {
        total--
        const left = (inflight.get(app.id) ?? 1) - 1
        if (left > 0) inflight.set(app.id, left)
        else inflight.delete(app.id)
      }
    } catch (error) {
      if (error instanceof BodyTimeout) return note(408)
      const reason =
        error instanceof AppProblem &&
        [
          'denied',
          'profile_mismatch',
          'not_ready',
          'offline',
          'overloaded',
          'runtime_unavailable',
          'not_found',
        ].includes(error.code)
          ? error.code
          : 'edge_unavailable'
      if ((warned.get(reason) ?? 0) <= Date.now()) {
        warned.set(reason, Date.now() + 30000)
        console.warn('Application gateway unavailable', reason)
      }
      return note(503)
    }
  }
}
