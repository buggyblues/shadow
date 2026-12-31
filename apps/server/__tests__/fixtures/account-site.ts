import { createCredentialMiddleware } from '../../src/middleware/auth.middleware'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { drizzle } from 'drizzle-orm/postgres-js'
import { Hono } from 'hono'
import postgres from 'postgres'
import type { AppContainer } from '../../src/bootstrap/services'
import { UserDao } from '../../src/modules/identity/data/user.dao'
import { UserSessionDao } from '../../src/modules/identity/data/user-session.dao'
import * as schema from '../../src/db/schema'
import { createAuthHandler } from '../../src/modules/identity/routes/auth.handler'
import { createHostedAppsHandler } from '../../src/modules/applications/routes/hosted-apps.handler'
import { createNotificationCenterHandler } from '../../src/modules/notifications/routes/notification-center.handler'
import { createPlatformAccountHandler } from '../../src/modules/identity/routes/platform-account.handler'
import { createFederationHandler } from '../../src/modules/integrations/routes/platform-federation.handler'
import { createSandboxJobHandler } from '../../src/modules/compute/routes/sandbox-job.handler'
import { accountSite, platformAccounts } from '../../src/middleware/platform-account'
import { AuthService } from '../../src/modules/identity/services/auth.service'
import type { cloudGrants } from '../../src/modules/compute/services/cloud-grants'
import type { OAuthClients } from '../../src/modules/integrations/services/platform-federation'
import { installHostedApps } from './hosted-apps'
import { installNotificationCenter } from './notification-center'
import { installProjectChannels } from './project-channels'

// Only non-identity side effects (welcome credits, referrals and membership
// provisioning) are stubbed. Both clients use the same PostgreSQL-backed credentials.
export async function accountFixture(
  origin: string,
  extraTables: string[] = [],
  existingTestSchema?: string,
  clients?: OAuthClients,
  permissions?: ReturnType<typeof cloudGrants>['permissions'],
  installJobs = true,
) {
  if (
    existingTestSchema &&
    (!process.env.NINOID_TEST_DATABASE_URL ||
      process.env.NINOID_TEST_DATABASE_URL !== process.env.DATABASE_URL ||
      !/^(community_test|collaboration_test|studio_import_test|public_pages|cold_community|plugin_lifecycle_test)_[0-9a-f]{12,32}$/.test(
        existingTestSchema,
      ))
  )
    throw Error('Invalid private test schema')
  const ns = existingTestSchema ?? 'account_test_' + randomUUID().replaceAll('-', '')
  const client = postgres(
    process.env.DATABASE_URL ?? 'postgresql://shadow:shadow@127.0.0.1:5432/shadow',
    { connection: { search_path: ns }, onnotice: () => {} },
  )
  const db = drizzle(client, { schema })
  const close = async () => {
    if (!existingTestSchema) await client.unsafe('drop schema if exists ' + ns + ' cascade')
    await client.end()
  }
  const site = accountSite(origin)!
  await client.unsafe('create schema if not exists ' + ns)
  try {
    for (const table of [
      'users',
      'user_sessions',
      'account_browser_sessions',
      'account_avatars',
      'account_signin_challenges',
      'account_profiles',
      'account_mailboxes',
      'oauth_accounts',
      ...extraTables,
    ])
      await client.unsafe(
        'create table ' + ns + '.' + table + ' (like public.' + table + ' including all)',
      )
    const directory = await readFile(
      new URL('../../src/db/migrations/0201_account_directory.sql', import.meta.url),
      'utf8',
    )
    for (const part of directory.split('--> statement-breakpoint')) await client.unsafe(part)
    const migration = await readFile(
      new URL('../../src/db/migrations/0143_platform_identity.sql', import.meta.url),
      'utf8',
    )
    await client.unsafe(migration.slice(migration.indexOf('CREATE VIEW')))
    if (extraTables.includes('channels') && extraTables.includes('messages'))
      await installProjectChannels(client)
    await installNotificationCenter(client)
    if (existingTestSchema) await installHostedApps(client)
    const userDao = new UserDao({ db }),
      userSessionDao = new UserSessionDao({ db })
    const auth = new AuthService({
      userDao,
      userSessionDao,
      inviteCodeDao: { findByUsedBy: async () => null },
      taskCenterService: { grantWelcomeReward: async () => {} },
      membershipService: { getMembership: async () => ({}) },
    } as unknown as ConstructorParameters<typeof AuthService>[0])
    const revoked: string[] = []
    let onRevoke: ((id: string) => void) | undefined
    const deps: Record<string, unknown> = {
      db,
      authService: auth,
      userDao,
      userSessionDao,
      io: { to: () => ({ emit: () => {}, disconnectSockets: () => {} }) },
      mediaService: { resolveMediaUrl: () => null },
    }
    const container = { resolve: (name: string) => deps[name] } as unknown as AppContainer
    const app = new Hono()
    // Independent simulated sites cannot share an anonymous gateway IP in
    // Redis. Explicit source headers still exercise the real limiter as-is.
    const source = '2001:db8::' + randomUUID().slice(0, 8).match(/.{4}/g)!.join(':')
    app.use('*', async (c, next) => {
      if (!c.req.header('x-real-ip') && !c.req.header('cf-connecting-ip'))
        c.req.raw.headers.set('x-real-ip', source)
      await next()
    })
    app.use('/api/*', platformAccounts(db, site))
    app.route('/api/v1/hosted-apps', createHostedAppsHandler(db))
    app.route('/api/v1/notification-center', createNotificationCenterHandler(db))
    app.route(
      '/',
      createPlatformAccountHandler(
        db,
        site,
        auth,
        (id) => {
          revoked.push(id)
          onRevoke?.(id)
        },
        permissions,
      ),
    )
    app.route('/api/auth', createFederationHandler(db, site, auth.provision, undefined, clients))
    app.use('*', createCredentialMiddleware(container))
    app.route('/api/auth', createAuthHandler(container))
    if (installJobs) app.route('/api/cloud/sandbox-jobs', createSandboxJobHandler(db, ''))
    return {
      onRevoked(fn: (id: string) => void) {
        onRevoke = fn
      },
      schema: ns,
      auth,
      db,
      app,
      site,
      client,
      close,
      revoked,
      container,
    }
  } catch (e) {
    await close()
    throw e
  }
}
