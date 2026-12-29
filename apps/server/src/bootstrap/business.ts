import { businessOperation } from './business-contract'
import { ZodError } from 'zod'
import { WorkspaceStorageError } from '../lib/workspace-objects'
import { type BusinessOperation, cloudRoutes, handlerFor, isBusinessUpload } from './routes'
import { Hono, type MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { AppContainer } from './services'
import { createRateLimitMiddleware } from '../middleware/rate-limit.middleware'

// UUID by default. A Space slug, invitation code, emoji and task key have
// distinct formats. Keep their exceptions scoped to the named parameter.
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const slug = /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,99}$/u
const checkIds: MiddlewareHandler = async (c, next) => {
  for (const [name, value] of Object.entries(c.req.param())) {
    if (typeof value !== 'string') return c.json({ code: 'INVALID_RESOURCE_ID' }, 400)
    if (
      name === 'contentSubscriptionId' &&
      value.startsWith('default:') &&
      uuid.test(value.slice(8))
    )
      continue
    if (name === 'taskKey' && /^[a-z][a-z0-9_]{0,63}$/.test(value)) continue
    if (name === 'serverId' && slug.test(value)) continue
    if (name === 'code' && /^[a-zA-Z0-9]{8}$/.test(value)) continue
    if (
      name === 'emoji' &&
      value.length > 0 &&
      value.length <= 32 &&
      !/[\\/?#%\u0000-\u001f]/.test(value)
    )
      continue
    if (!uuid.test(value)) return c.json({ code: 'INVALID_RESOURCE_ID' }, 400)
  }
  await next()
}

// Publish only reviewed operations. Retain validators, authorization middleware and
// handler order. Reject an outdated selection during startup instead of silently
// dropping a policy or mounting a newly added full-server endpoint.
function select(source: Hono, bindings: ReadonlyMap<string, BusinessOperation>) {
  const selected = new Hono()
  const expected = new Set(bindings.keys())
  const seen = new Set<string>()
  for (const route of source.routes) {
    if (route.method === 'ALL') {
      selected.use(route.path, route.handler)
      continue
    }
    const key = route.method + ' ' + route.path
    if (!expected.has(key)) continue
    if (!seen.has(key)) {
      if (route.path.includes(':')) selected.on(route.method, route.path, checkIds)
      selected.on(route.method, route.path, businessOperation(bindings.get(key)!))
    }
    selected.on(route.method, route.path, route.handler)
    seen.add(key)
  }
  for (const key of expected) if (!seen.has(key)) throw Error('Missing business route ' + key)
  return selected
}

const codePattern = /^[A-Z][A-Z0-9_]{1,80}$/
const defaults: Record<number, string> = {
  400: 'INVALID_REQUEST',
  401: 'AUTHENTICATION_REQUIRED',
  402: 'PAYMENT_REQUIRED',
  403: 'FORBIDDEN',
  404: 'RESOURCE_NOT_FOUND',
  409: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'INVALID_CONTENT_TYPE',
  429: 'RATE_LIMITED',
}

// First-party errors expose stable codes and rate limits. A handler may also
// return internal details, which must stay outside that interface.
const normalizeErrors: MiddlewareHandler = async (c, next) => {
  await next()
  const status = c.res.status
  if (status < 400) return
  const body = (await c.res
    .clone()
    .json()
    .catch(() => null)) as { code?: unknown; error?: unknown; retryAfter?: unknown } | null
  const supplied = body?.code ?? (status < 500 ? body?.error : null)
  const code =
    typeof supplied === 'string' && codePattern.test(supplied)
      ? supplied
      : (defaults[status] ?? (status >= 500 ? 'BUSINESS_UNAVAILABLE' : 'REQUEST_REJECTED'))
  const seconds = body?.retryAfter
  const retryAfter =
    typeof seconds === 'number' && Number.isSafeInteger(seconds) && seconds > 0
      ? seconds
      : undefined
  c.res = c.json({ code, retryAfter }, status as 400)
}

export function businessRoutes(container: AppContainer) {
  const app = new Hono()
  app.use('*', normalizeErrors)
  app.onError((err, c) => {
    if (err instanceof WorkspaceStorageError) return c.json({ code: 'STORAGE_UNAVAILABLE' }, 503)
    if (err instanceof ZodError) return c.json({ code: 'INVALID_REQUEST' }, 400)
    const e = err as Error & { status?: number; code?: string }
    if (
      e.status === 503 &&
      [
        'PROJECT_INVITATIONS_UNAVAILABLE',
        'PAYMENT_SERVICE_UNAVAILABLE',
        'PAYMENT_INTENT_UNAVAILABLE',
        'PAYMENT_ORDER_NOT_READY',
        'WALLET_UNAVAILABLE',
        'EMAIL_DELIVERY_NOT_CONFIGURED',
        'VOICE_RTC_NOT_CONFIGURED',
        'VOICE_PRESENCE_UNAVAILABLE',
      ].includes(e.code ?? '')
    )
      return c.json({ code: e.code }, 503)
    if (
      e.status === 502 &&
      ['EMAIL_SEND_FAILED', 'PAYMENT_PROVIDER_UNAVAILABLE'].includes(e.code ?? '')
    )
      return c.json({ code: e.code }, 502)
    const status =
      e.status && Number.isInteger(e.status) && e.status >= 400 && e.status < 500 ? e.status : 500
    const code =
      status !== 500 && codePattern.test(e.code || '')
        ? e.code
        : status === 500
          ? 'BUSINESS_UNAVAILABLE'
          : 'REQUEST_REJECTED'
    return c.json({ code }, status as 400)
  })
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store')
    if (!c.get('platformAccount') || c.req.header('authorization') !== undefined)
      return c.json({ code: 'AUTHENTICATION_REQUIRED' }, 401)
    if (
      ['POST', 'PUT', 'PATCH'].includes(c.req.method) &&
      c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase() !==
        (isBusinessUpload(c.req) ? 'multipart/form-data' : 'application/json')
    )
      return c.json({ code: 'INVALID_CONTENT_TYPE' }, 415)
    const query = c.req.queries()
    for (const [name, values] of Object.entries(query)) {
      if (values.length !== 1) return c.json({ code: 'DUPLICATE_QUERY_PARAMETER' }, 400)
      if (
        ['userId', 'shopId', 'skuId', 'orderId', 'viewerUserId', 'serverId'].includes(name) &&
        !uuid.test(values[0] ?? '')
      )
        return c.json({ code: 'INVALID_RESOURCE_ID' }, 400)
    }
    for (const key of ['limit', 'offset']) {
      const value = c.req.query(key)
      if (
        value !== undefined &&
        (!/^\d{1,8}$/.test(value) || (key === 'limit' && (+value < 1 || +value > 100)))
      )
        return c.json({ code: 'INVALID_PAGINATION' }, 400)
    }
    await next()
  })
  const limitJson = bodyLimit({
    maxSize: 128 * 1024,
    onError: (c) => c.json({ code: 'PAYLOAD_TOO_LARGE' }, 413),
  })
  app.use('*', (c, next) => (isBusinessUpload(c.req) ? next() : limitJson(c, next)))
  app.use(
    '*',
    createRateLimitMiddleware({
      namespace: 'account-business',
      windowMs: 60000,
      limit: 240,
      keyGenerator: (c) => c.get('platformAccount')!.userId,
    }),
  )
  app.use('*', async (c, next) => {
    if (
      ['POST', 'PUT', 'PATCH'].includes(c.req.method) &&
      c.req.raw.body &&
      !isBusinessUpload(c.req)
    ) {
      const parsed: unknown = await c.req.json().catch(() => null)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        return c.json({ code: 'INVALID_JSON_BODY' }, 400)
    }
    await next()
  })
  for (const route of cloudRoutes) {
    if (!route.account) continue
    app.route(route.account.path, select(handlerFor(container, route), route.account.bindings))
  }
  app.all('*', (c) => c.json({ code: 'OPERATION_NOT_PUBLISHED' }, 404))
  return app
}
