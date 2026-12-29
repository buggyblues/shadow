import { sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { Server } from 'socket.io'
import type { Database } from '../db'
import type { AccountSite } from '../middleware/platform-account'
import { platformAccounts } from '../middleware/platform-account'
import { createHostingHandler } from '../modules/agents/routes/harness-hosting.handler'
import { createApplicationSessionHandler } from '../modules/applications/routes/application-session.handler'
import { createHostedAppsHandler } from '../modules/applications/routes/hosted-apps.handler'
import { createStripeWebhookHandler } from '../modules/billing/routes/stripe-webhook.handler'
import { createComputerControlHandler } from '../modules/compute/routes/computer-control.handler'
import { createSandboxJobHandler } from '../modules/compute/routes/sandbox-job.handler'
import { createPlatformAccountHandler } from '../modules/identity/routes/platform-account.handler'
import { createRecoveryHandler } from '../modules/identity/routes/recovery'
import { disconnectDevice } from '../modules/identity/sessions'
import { createOAuthResourceHandler } from '../modules/integrations/routes/oauth.handler'
import { createNotificationCenterHandler } from '../modules/notifications/routes/notification-center.handler'
import { createProjectServicesHandler } from '../modules/projects/routes/project-services.handler'
import { createPublicAvatarHandler } from '../modules/storage/routes/media.handler'
import { createSandboxWorkspaceHandler } from '../modules/storage/routes/sandbox-workspace.handler'
import { businessRoutes } from './business'
import { businessPath } from './routes'
import type { AppContainer } from './services'

type AccountOptions = {
  site: AccountSite
  container: AppContainer
  federation: Hono
  io: Server
}

export function mountProofSessions(
  app: Hono,
  container: AppContainer,
  profile: 'full' | 'account',
) {
  const db = container.resolve('db')
  if (profile === 'account') app.route('/api/oauth', createOAuthResourceHandler(container))
  app.use('/api/v1/webhooks/stripe', bodyLimit({ maxSize: 1024 * 1024 }))
  app.route('/api/v1/webhooks/stripe', createStripeWebhookHandler(container))
  app.route('/api/cloud/applications', createApplicationSessionHandler(db))
}

export function mountAccounts(
  app: Hono,
  { site, container, federation, io }: AccountOptions,
  profile: 'full' | 'account',
) {
  const db = container.resolve('db')
  // The gateway's federation handoff verifies the source site itself.
  if (profile === 'account') app.route('/api', createPublicAvatarHandler(container))
  if (profile === 'account') app.route('/api/auth', federation)
  app.use('/api/*', platformAccounts(db, site))
  if (profile === 'account') app.route('/api/auth', createRecoveryHandler(container, true))
  if (profile === 'full') app.route('/api/auth', federation)
  app.route('/api/v1/hosted-apps', createHostedAppsHandler(db))
  app.route('/api/v1/notification-center', createNotificationCenterHandler(db))
  app.route('/api/v1/project-services', createProjectServicesHandler(db))
  app.route(
    '/',
    createPlatformAccountHandler(db, site, container.resolve('authService'), (id) => {
      disconnectDevice(io, id)
    }),
  )
  app.route(businessPath, businessRoutes(container))
}

export function mountCompute(
  app: Hono,
  db: Database,
  profile: 'full' | 'account',
  runtime?: Parameters<typeof createComputerControlHandler>[5],
) {
  if (profile === 'account')
    app.use('/api/cloud/*', async (c, next) => {
      if (!c.get('platformAccount')) return c.json({ code: 'AUTHENTICATION_REQUIRED' }, 401)
      await next()
    })
  app.route(
    '/api/cloud/computers',
    createComputerControlHandler(db, undefined, undefined, undefined, undefined, runtime),
  )
  app.route('/api/cloud/hostings', createHostingHandler(db))
  app.route('/api/cloud/sandbox-workspaces', createSandboxWorkspaceHandler(db))
  app.route('/api/cloud/sandbox-jobs', createSandboxJobHandler(db))
}

export function createAccountApp(
  options: AccountOptions,
  runtime?: Parameters<typeof createComputerControlHandler>[5],
) {
  const { site, container, io, federation } = options
  const db = container.resolve('db')
  const app = new Hono()
  app.onError((e, c) => {
    // Never log request URLs, cookies, credential bodies or database query values.
    console.error('Platform request failed', c.req.method, e.name)
    return c.json({ code: 'REQUEST_FAILED' }, 500)
  })
  app.get('/health', async (c) => {
    await db.execute(sql`select 1`)
    return c.json({ status: 'ok' })
  })
  mountProofSessions(app, container, 'account')
  mountAccounts(app, { site, container, io, federation }, 'account')
  mountCompute(app, db, 'account', runtime)
  return app
}
