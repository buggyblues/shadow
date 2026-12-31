import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { cors } from 'hono/cors'
import { logger } from '../infrastructure/logger'
import { createCredentialMiddleware } from '../middleware/auth.middleware'
import { loggerMiddleware, safeRequestPath } from '../middleware/logger.middleware'
import { accountSite } from '../middleware/platform-account'
import { securityHeadersMiddleware } from '../middleware/security-headers.middleware'
import { createAgentRuntimeHandler } from '../modules/agents/routes/agent-runtime.handler'
import { createAgentEventHandler } from '../modules/agents/routes/agent-trigger.handler'
import { createFederationHandler } from '../modules/integrations/routes/platform-federation.handler'
import { mountAccounts, mountCompute, mountProofSessions } from './platform'
import { isBusinessUpload, mountClientRoutes } from './routes'
import type { AppContainer } from './services'

export function createApp(container: AppContainer) {
  const app = new Hono()

  // Global error handler (Hono's onError ensures proper JSON responses)
  app.onError((error, c) => {
    const message = error instanceof Error ? error.message : 'Internal Server Error'
    const appError = error as {
      status?: number
      code?: string
      params?: Record<string, unknown>
      capability?: string
      membership?: unknown
      requiredAmount?: number
      balance?: number
      shortfall?: number
      nextAction?: string
    }
    const status = appError.status ?? 500
    const errorCode = appError.code ?? (status >= 500 ? 'INTERNAL_ERROR' : undefined)

    logger.error(
      {
        type: error.name,
        code: errorCode,
        status,
        path: safeRequestPath(c.req.path),
        method: c.req.method,
      },
      'Request failed',
    )

    return c.json(
      {
        ok: false,
        error: errorCode ?? message,
        ...(errorCode ? { code: errorCode } : {}),
        ...(appError.params ? { params: appError.params } : {}),
        ...(appError.capability ? { capability: appError.capability } : {}),
        ...(appError.membership ? { membership: appError.membership } : {}),
        ...(typeof appError.requiredAmount === 'number'
          ? { requiredAmount: appError.requiredAmount }
          : {}),
        ...(typeof appError.balance === 'number' ? { balance: appError.balance } : {}),
        ...(typeof appError.shortfall === 'number' ? { shortfall: appError.shortfall } : {}),
        ...(appError.nextAction ? { nextAction: appError.nextAction } : {}),
      },
      status as 400,
    )
  })

  // Determine allowed CORS origins
  const corsOrigin = process.env.CORS_ORIGIN
    ? process.env.CORS_ORIGIN.split(',').map((o) => o.trim())
    : process.env.NODE_ENV === 'production'
      ? undefined
      : ['http://localhost:3000']

  if (process.env.NODE_ENV === 'production' && !corsOrigin) {
    throw new Error(
      'CORS_ORIGIN environment variable is required in production. Set it to a comma-separated list of allowed origins.',
    )
  }

  // Global middleware
  const browserCors = cors({ origin: corsOrigin!, credentials: true })
  app.use('*', (c, next) =>
    /^\/api\/cloud\/applications\//.test(c.req.path) ? next() : browserCors(c, next),
  )
  app.use('*', securityHeadersMiddleware)
  app.use('*', loggerMiddleware)
  const defaultLimit = bodyLimit({ maxSize: 50 * 1024 * 1024 })
  app.use('*', (c, next) =>
    isBusinessUpload(c.req) ||
    (c.req.method === 'PUT' &&
      /^\/api\/cloud\/sandbox-workspaces\/[a-f0-9-]{36}\/file$/i.test(c.req.path)) ||
    (c.req.method === 'POST' &&
      /^\/api\/v1\/project-services\/[^/]+\/channels\/[^/]+\/messages\/attachments$/.test(
        c.req.path,
      ))
      ? next()
      : defaultLimit(c, next),
  )

  mountProofSessions(app, container, 'full')
  app.route('/api/cloud/events', createAgentEventHandler(container.resolve('db')))
  app.route('/api/v1/studio/projects', createAgentRuntimeHandler(container.resolve('db')))

  const site = accountSite()
  if (site) {
    const db = container.resolve('db')
    mountAccounts(
      app,
      {
        site,
        container,
        io: container.resolve('io'),
        federation: createFederationHandler(db, site, container.resolve('authService').provision),
      },
      'full',
    )
  }

  app.use('*', createCredentialMiddleware(container))

  // Health check
  app.get('/health', (c) => c.json({ status: 'ok', timestamp: new Date().toISOString() }))

  mountCompute(app, container.resolve('db'), 'full')
  mountClientRoutes(app, container)

  // 404 handler
  app.notFound((c) => c.json({ ok: false, error: 'Not Found' }, 404))

  return app
}
