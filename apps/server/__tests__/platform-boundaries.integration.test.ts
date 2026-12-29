import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { expect, it, vi } from 'vitest'
import type { Database } from '../src/db'
import * as schema from '../src/db/schema'
import { assertDatabaseSchemaInvariants } from '../src/db/schema-invariants'
import { metadataSchema } from '../src/modules/messaging/validation/message.schema'

vi.stubEnv('JWT_SECRET', 'local-platform-boundary-tests-only')
vi.stubEnv('SHADOW_ACCOUNT_ORIGIN', '')
const { createApp } = await import('../src/bootstrap/application')
const { createAppContainer } = await import('../src/bootstrap/services')

it('rejects task-specific cards while retaining ordinary IM extensions', () => {
  for (const kind of ['task', 'task_result']) {
    expect(metadataSchema.safeParse({ cards: [{ kind, id: 'stale' }] }).success).toBe(false)
  }
  const cards = [
    { kind: 'poll', pollId: 'vote' },
    { kind: 'message_reference', title: 'Review' },
  ]
  expect(metadataSchema.parse({ cards })).toEqual({ cards })
})

it('mounts the current cloud protocol and IM without legacy controllers', async () => {
  const db = drizzle.mock({ schema }) as unknown as Database
  const container = createAppContainer(db)
  const app = createApp(container)
  const routes = app.routes.filter((route) => route.method !== 'ALL').map((route) => route.path)
  const oldEntry =
    /^\/api\/(?:computers|cloud-computers|cloud-saas|connector|buddy-inboxes|admin\/cloud-templates|cloud\/(?:activity|clusters|configs|deploy|deployments|env-vars|exposures|templates))(?:\/|$)/
  expect(routes.filter((path) => oldEntry.test(path))).toEqual([])
  expect(routes.filter((path) => /\/(?:notifications|invite-member)(?:\/|$)/.test(path))).toEqual(
    [],
  )
  expect(
    routes.filter((path) => /\/(?:inboxes|inbox\/tasks|cards\/:cardId)(?:\/|$)/.test(path)),
  ).toEqual([])
  for (const name of [
    'cloudDeploymentProcessor',
    'cloudService',
    'kubernetesOpsGateway',
    'connectorService',
    'buddyInboxService',
    'notificationService',
    'notificationDao',
    'notificationDeliveryService',
    'spaceAppNotificationService',
  ]) {
    expect(container.registrations).not.toHaveProperty(name)
  }
  expect(routes).toEqual(
    expect.arrayContaining([
      '/api/cloud/computers/:id/triggers',
      '/api/cloud/computers/:id/turns',
      '/api/cloud/hostings/releases',
      '/api/cloud/sandbox-jobs/:id',
      '/api/channels/:id/bootstrap',
      '/api/channels/dm',
      '/api/servers/:id/bots',
      '/api/bots/:id/usage-snapshot',
      '/api/servers/:serverId/space-apps/:appKey/launch/members',
      '/api/servers/:serverId/space-apps/:appKey/launch/bot-grants/ensure',
    ]),
  )
  for (const name of ['computers', 'hostings', 'sandbox-workspaces', 'sandbox-jobs']) {
    const response = await app.request('/api/cloud/' + name, { method: 'POST' })
    expect(response.status).toBe(401)
  }
  const health = await app.request('/health')
  expect(health.status).toBe(200)
  expect(health.headers.get('X-Frame-Options')).toBe('DENY')
})

it.skipIf(!process.env.DATABASE_URL)(
  'serves IM and usage snapshots without the deployment database',
  async () => {
    const namespace = 'platform_' + randomUUID().replaceAll('-', '')
    const client = postgres(process.env.DATABASE_URL!, {
      max: 1,
      connection: { search_path: namespace },
    })
    try {
      await client.unsafe('create schema ' + namespace)
      for (const name of [
        'project_invitations',
        'entitlement_periods',
        'reviews',
        'membership_plans',
        'membership_subscriptions',
        'membership_periods',
        'reward_point_accounts',
        'reward_point_entries',
        'account_email_challenges',
        'account_mailboxes',
        'wallet_receipt_outbox',
        'account_password_recoveries',
        'payment_orders',
        'payment_reversals',
        'payment_recovery_entries',
        'conversation_reads',
        'message_submissions',
        'attachments',
        'project_attachment_objects',
        'workspace_usage',
        'workspace_object_refs',
        'friendships',
        'agent_listings',
        'agent_listing_retired_prices',
        'rental_message_holds',
        'rental_violations',
        'rental_claim_reviews',
        'rental_usage_records',
        'space_app_command_tokens',
        'space_app_command_consents',
        'user_sessions',
        'buddy_identity_history',
        'oauth_apps',
        'oauth_consents',
        'oauth_authorization_codes',
        'oauth_access_tokens',
        'oauth_refresh_tokens',
        'media_upload_origins',
        'workspaces',
        'workspace_nodes',
        'account_avatars',
        'account_signin_challenges',
        'sandbox_snapshots',
        'cloud_computers',
        'cloud_harness_leases',
        'cloud_harness_nodes',
        'cloud_workstations',
        'cloud_computer_drives',
        'cloud_drive_plans',
        'cloud_access_nodes',
        'cloud_studio_hostings',
        'channels',
        'agents',
        'agent_credentials',
        'agent_policies',
        'cloud_agent_usage_snapshots',
        'users',
        'wallets',
      ]) {
        await client.unsafe(
          'create table ' + namespace + '.' + name + ' (like public.' + name + ' including all)',
        )
      }
      await client`ALTER TABLE channels ADD COLUMN IF NOT EXISTS project_channel_key text`
      const db = drizzle(client, { schema })
      await assertDatabaseSchemaInvariants(db)
      const container = createAppContainer(db)
      const ownerId = randomUUID()
      const userId = randomUUID()
      const agentId = randomUUID()
      const serverId = randomUUID()
      await db.insert(schema.channels).values([
        { name: 'general', serverId, position: 1 },
        { name: 'private', serverId, position: 2, isPrivate: true, topic: 'Team only' },
        { name: 'retired', serverId, isPrivate: true, topic: 'shadow:buddy-inbox:' + agentId },
        { name: 'unrelated', serverId: randomUUID() },
      ])
      const channels = await container.resolve('channelDao').findByServerId(serverId)
      expect(channels.map((channel) => channel.name)).toEqual(['general', 'private'])

      await db
        .insert(schema.agents)
        .values({ id: agentId, userId, ownerId, kernelType: 'custom', status: 'running' })
      await db.insert(schema.users).values({
        id: ownerId,
        username: 'tester',
        email: 'tester@example.test',
        passwordHash: 'unused',
      })
      await db.insert(schema.wallets).values({ userId: ownerId, balance: 3, frozenAmount: 1 })
      const app = createApp(container)
      const headers = {
        Authorization:
          'Bearer ' +
          (
            await container
              .resolve('accountCredentials')
              .createSessionTokens((await container.resolve('userDao').findById(ownerId))!)
          ).accessToken,
      }
      const summary = await app.request('/api/auth/menu-summary', { headers })
      expect(summary.status).toBe(200)
      expect(await summary.json()).toEqual({
        wallet: { balance: 3, frozenAmount: 1 },
        bot: { count: 1 },
      })
      for (const path of [
        '/api/notifications',
        '/api/notifications/unread-count',
        '/api/notifications/scoped-unread',
        '/api/notifications/preferences',
        '/api/notifications/channel-preferences',
        '/api/notifications/space-app-preferences',
        '/api/cloud/templates',
        '/api/cloud-computers',
        '/api/computers',
        '/api/connector/computers',
        '/api/buddy-inboxes',
      ]) {
        const response = await app.request(path, { headers })
        expect(response.status).toBe(404)
      }

      await db
        .insert(schema.users)
        .values({
          id: userId,
          username: 'reporter',
          email: 'reporter@example.test',
          passwordHash: 'unused',
          isBot: true,
        })
      const service = container.resolve('botService')
      const { token } = await service.generateToken(agentId, ownerId)
      const report = (body: object, authorization = 'Bearer ' + token, target = agentId) =>
        app.request('/api/bots/' + target + '/usage-snapshot', {
          method: 'POST',
          headers: { Authorization: authorization, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
      expect((await report({}, headers.Authorization)).status).toBe(403)
      expect((await report({}, 'Bearer ' + token, randomUUID())).status).toBe(403)
      for (const invalid of [
        { totalTokens: 2147483648 },
        { source: '   ' },
        { totalUsd: -1 },
        {
          providers: [
            { provider: 'a', totalTokens: 2147483647 },
            { provider: 'b', totalTokens: 1 },
          ],
        },
        { ownerId },
        { botId: agentId },
        { agentId },
      ])
        expect((await report(invalid)).status).toBe(400)
      const response = await report({
        providers: [
          { provider: 'one', totalTokens: 5 },
          { provider: 'two', totalTokens: 7 },
        ],
        raw: { trace: 'private' },
        generatedAt: '2024-02-01T00:00:00Z',
      })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ ok: true })
      const snapshots = () => db.select().from(schema.cloudBotUsageSnapshots)
      expect(await snapshots()).toMatchObject([
        { ownerId, botId: agentId, botUserId: userId, totalTokens: 12, source: 'bot' },
      ])
      expect(
        (await report({ source: 'runtime', totalTokens: 25, generatedAt: '2024-04-01T00:00:00Z' }))
          .status,
      ).toBe(200)
      expect((await report({ totalTokens: 1, generatedAt: '2024-03-01T00:00:00Z' })).status).toBe(
        200,
      )
      expect(await snapshots()).toMatchObject([
        { ownerId, botId: agentId, totalTokens: 25, source: 'runtime', providers: [], raw: null },
      ])
      await service.generateToken(agentId, ownerId)
      expect((await report({ totalTokens: 50 })).status).toBe(401)
      expect(await snapshots()).toMatchObject([{ totalTokens: 25 }])
    } finally {
      await client.unsafe('drop schema if exists ' + namespace + ' cascade')
      await client.end()
    }
  },
)
