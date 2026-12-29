import { createServerSchema } from '../../community/validation/server.schema'
import { createChannelSchema } from '../../messaging/validation/channel.schema'
import { requireDevice } from '../../identity/authorization'
import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../../bootstrap/services'
import { authMiddleware } from '../../../middleware/auth.middleware'
import {
  createOAuthAuthMiddleware,
  oauthScopeMiddleware,
} from '../../../middleware/oauth-auth.middleware'
import type { OAuthActor } from '../../../security/actor'
import {
  authorizeApproveSchema,
  authorizeQuerySchema,
  createOAuthAppSchema,
  oauthBotSendMessageSchema,
  oauthSendMessageSchema,
  revokeConsentSchema,
  tokenExchangeSchema,
  updateOAuthAppSchema,
} from '../validation/oauth.schema'

const oauthCommerceEntitlementQuerySchema = z.object({
  resourceType: z.string().min(1).max(80).optional(),
  resourceId: z.string().min(1).max(240).optional(),
  capability: z.string().min(1).max(80).optional(),
})

const oauthCommerceMetadataSchema = z
  .record(
    z.string().min(1).max(80),
    z.union([z.string().max(500), z.number(), z.boolean(), z.null()]),
  )
  .refine((value) => Object.keys(value).length <= 20, {
    message: 'metadata can include at most 20 keys',
  })
  .refine((value) => JSON.stringify(value).length <= 2048, {
    message: 'metadata must be 2KB or smaller',
  })

function oauthAuthorizationRedirectUrl(
  input: { redirectUri: string },
  result: { code: string; state?: string },
) {
  const url = new URL(input.redirectUri)
  url.searchParams.set('code', result.code)
  if (result.state) {
    url.searchParams.set('state', result.state)
  }
  return url.toString()
}

const oauthCommerceEntitlementRedeemSchema = z.object({
  idempotencyKey: z.string().min(8).max(200),
  resourceType: z.string().min(1).max(80).optional(),
  resourceId: z.string().min(1).max(240).optional(),
  capability: z.string().min(1).max(80).optional(),
  metadata: oauthCommerceMetadataSchema.optional(),
})

export function createOAuthHandler(container: AppContainer) {
  const oauthHandler = new Hono()

  // ─── App Management (authenticated) ───────────────

  // POST /api/oauth/apps — create an OAuth app
  oauthHandler.post(
    '/apps',
    authMiddleware,
    requireDevice,
    zValidator('json', createOAuthAppSchema),
    async (c) => {
      const oauthService = container.resolve('oauthService')
      const membershipService = container.resolve('membershipService')
      const user = c.get('user')
      const input = c.req.valid('json')
      await membershipService.requireMember(user.userId, 'oauth_app:create')
      c.header('cache-control', 'no-store')
      const result = await oauthService.createApp(user.userId, input)
      return c.json(result, 201)
    },
  )

  // GET /api/oauth/apps — list my OAuth apps
  oauthHandler.get('/apps', authMiddleware, requireDevice, async (c) => {
    const oauthService = container.resolve('oauthService')
    const user = c.get('user')
    const result = await oauthService.listApps(user.userId)
    return c.json(result)
  })

  // PATCH /api/oauth/apps/:appId — update an OAuth app
  oauthHandler.patch(
    '/apps/:appId',
    authMiddleware,
    requireDevice,
    zValidator('json', updateOAuthAppSchema),
    async (c) => {
      const oauthService = container.resolve('oauthService')
      const user = c.get('user')
      const { appId } = c.req.param()
      const input = c.req.valid('json')
      const result = await oauthService.updateApp(user.userId, appId, input)
      return c.json(result)
    },
  )

  // DELETE /api/oauth/apps/:appId — delete an OAuth app
  oauthHandler.delete('/apps/:appId', authMiddleware, requireDevice, async (c) => {
    const oauthService = container.resolve('oauthService')
    const user = c.get('user')
    const appId = c.req.param('appId')!
    await oauthService.deleteApp(user.userId, appId)
    return c.json({ ok: true })
  })

  // POST /api/oauth/apps/:appId/reset-secret — reset client secret
  oauthHandler.post('/apps/:appId/reset-secret', authMiddleware, requireDevice, async (c) => {
    const oauthService = container.resolve('oauthService')
    const user = c.get('user')
    const appId = c.req.param('appId')!
    c.header('cache-control', 'no-store')
    const result = await oauthService.resetSecret(user.userId, appId)
    return c.json(result)
  })

  // ─── Authorization Endpoint ───────────────────────

  // GET /api/oauth/authorize — validate & return app info (for authorization page)
  oauthHandler.get(
    '/authorize',
    authMiddleware,
    requireDevice,
    zValidator('query', authorizeQuerySchema),
    async (c) => {
      const oauthGrantService = container.resolve('oauthGrantService')
      const query = c.req.valid('query')
      const result = await oauthGrantService.validateAuthorizeRequest(
        query.client_id,
        query.redirect_uri,
        query.scope,
        query.code_challenge,
        query.code_challenge_method,
      )
      return c.json({ ...result, redirectUri: query.redirect_uri, state: query.state })
    },
  )

  // POST /api/oauth/authorize — user approves authorization
  oauthHandler.post(
    '/authorize',
    authMiddleware,
    requireDevice,
    zValidator('json', authorizeApproveSchema),
    async (c) => {
      const oauthGrantService = container.resolve('oauthGrantService')
      const user = c.get('user')
      const input = c.req.valid('json')
      const result = await oauthGrantService.approveAuthorization(user.userId, input)
      c.header('cache-control', 'no-store')
      return c.json({ redirectUrl: oauthAuthorizationRedirectUrl(input, result) })
    },
  )

  // POST /api/oauth/authorize/silent — authorize only when an existing consent covers the scope
  oauthHandler.post(
    '/authorize/silent',
    authMiddleware,
    requireDevice,
    zValidator('json', authorizeApproveSchema),
    async (c) => {
      const oauthGrantService = container.resolve('oauthGrantService')
      const user = c.get('user')
      const input = c.req.valid('json')
      const result = await oauthGrantService.approveAuthorizationFromExistingConsent(
        user.userId,
        input,
      )
      c.header('cache-control', 'no-store')
      return c.json({ redirectUrl: oauthAuthorizationRedirectUrl(input, result) })
    },
  )

  // ─── Consent Management ───────────────────────────

  // GET /api/oauth/consents — list user's authorized apps
  oauthHandler.get('/consents', authMiddleware, requireDevice, async (c) => {
    const oauthGrantService = container.resolve('oauthGrantService')
    const user = c.get('user')
    const result = await oauthGrantService.listUserConsents(user.userId)
    return c.json(result)
  })

  // POST /api/oauth/revoke — revoke consent for an app
  oauthHandler.post(
    '/revoke',
    authMiddleware,
    requireDevice,
    zValidator('json', revokeConsentSchema),
    async (c) => {
      const oauthGrantService = container.resolve('oauthGrantService')
      const user = c.get('user')
      const { appId } = c.req.valid('json')
      await oauthGrantService.revokeConsent(user.userId, appId)
      return c.json({ ok: true })
    },
  )

  oauthHandler.route('/', createOAuthResourceHandler(container))
  return oauthHandler
}

// Mounted before first-party cookie resolution. These routes accept application
// credentials only. Device approvals remain on the explicitly selected routes.
export function createOAuthResourceHandler(container: AppContainer) {
  const oauthHandler = new Hono()
  oauthHandler.onError((error, c) => {
    const e = error as { status?: number; code?: string }
    const status =
      error instanceof z.ZodError
        ? 400
        : e.status && Number.isInteger(e.status) && e.status >= 400 && e.status < 500
          ? e.status
          : 500
    const code =
      status === 500
        ? 'OAUTH_UNAVAILABLE'
        : /^[A-Z][A-Z0-9_]{1,80}$/.test(e.code ?? '')
          ? e.code
          : status === 401
            ? 'INVALID_CREDENTIALS'
            : status === 403
              ? 'FORBIDDEN'
              : 'OAUTH_REQUEST_REJECTED'
    c.header('cache-control', 'no-store')
    return c.json(
      {
        ok: false,
        code,
        error:
          status === 500
            ? 'server_error'
            : status === 401
              ? 'invalid_token'
              : status === 403
                ? 'insufficient_scope'
                : 'invalid_request',
      },
      status as 400,
    )
  })
  const oauthAuthMiddleware = createOAuthAuthMiddleware(container)
  // ─── Token Endpoint ───────────────────────────────

  // POST /api/oauth/token — exchange code or refresh token
  oauthHandler.post('/token', zValidator('json', tokenExchangeSchema), async (c) => {
    const oauthGrantService = container.resolve('oauthGrantService')
    c.header('cache-control', 'no-store')
    const input = c.req.valid('json')

    if (input.grant_type === 'authorization_code') {
      const result = await oauthGrantService.exchangeAuthorizationCode(
        input.code,
        input.client_id,
        input.client_secret,
        input.redirect_uri,
        input.code_verifier,
      )
      return c.json(result)
    }

    // refresh_token
    const result = await oauthGrantService.refreshAccessToken(
      input.refresh_token,
      input.client_id,
      input.client_secret,
    )
    return c.json(result)
  })

  // ─── UserInfo Endpoint ────────────────────────────

  // GET /api/oauth/userinfo — get user info with OAuth token
  oauthHandler.get('/userinfo', async (c) => {
    const oauthGrantService = container.resolve('oauthGrantService')
    const authHeader = c.req.header('Authorization')
    if (!authHeader?.startsWith('Bearer ')) {
      return c.json({ ok: false, error: 'Missing access token' }, 401)
    }
    const token = authHeader.slice(7)
    const result = await oauthGrantService.getUserInfo(token)
    return c.json(result)
  })

  // ─── OAuth API Endpoints (token-authenticated) ────

  // GET /api/oauth/commerce/entitlements — app-scoped entitlement access check
  oauthHandler.get(
    '/commerce/entitlements',
    oauthAuthMiddleware,
    oauthScopeMiddleware(['commerce:read']),
    zValidator('query', oauthCommerceEntitlementQuerySchema),
    async (c) => {
      const entitlementAccessService = container.resolve('entitlementAccessService')
      const query = c.req.valid('query')
      const result = await entitlementAccessService.checkOAuthExternalAppAccess({
        actor: c.get('actor') as OAuthActor,
        resourceType: query.resourceType,
        resourceId: query.resourceId,
        capability: query.capability,
      })
      return c.json(result)
    },
  )

  // POST /api/oauth/commerce/entitlements/redeem — redeem one app-scoped entitlement
  oauthHandler.post(
    '/commerce/entitlements/redeem',
    oauthAuthMiddleware,
    oauthScopeMiddleware(['commerce:write']),
    zValidator('json', oauthCommerceEntitlementRedeemSchema),
    async (c) => {
      const entitlementAccessService = container.resolve('entitlementAccessService')
      const input = c.req.valid('json')
      const result = await entitlementAccessService.redeemOAuthExternalAppEntitlement({
        actor: c.get('actor') as OAuthActor,
        idempotencyKey: input.idempotencyKey,
        resourceType: input.resourceType,
        resourceId: input.resourceId,
        capability: input.capability,
        metadata: input.metadata,
      })
      return c.json(result)
    },
  )

  // GET /api/oauth/servers — list user's servers
  oauthHandler.get(
    '/servers',
    oauthAuthMiddleware,
    oauthScopeMiddleware(['servers:read']),
    async (c) => {
      const oauthService = container.resolve('oauthService')
      const result = await oauthService.getServers(c.get('actor'))
      return c.json(result)
    },
  )

  // POST /api/oauth/servers — create a server
  oauthHandler.post(
    '/servers',
    oauthAuthMiddleware,
    oauthScopeMiddleware(['servers:write']),
    zValidator('json', createServerSchema.pick({ name: true, description: true }).strict()),
    async (c) => {
      const oauthService = container.resolve('oauthService')
      const membershipService = container.resolve('membershipService')
      const actor = c.get('actor')
      const token = c.get('oauthToken')
      const body = c.req.valid('json')
      await membershipService.requireMember(token.userId, 'server:create')
      const result = await oauthService.createServer(actor, body)
      return c.json(result, 201)
    },
  )

  // POST /api/oauth/servers/:id/invite — invite user to server
  oauthHandler.post(
    '/servers/:id/invite',
    oauthAuthMiddleware,
    oauthScopeMiddleware(['servers:write']),
    zValidator('param', z.object({ id: z.string().uuid() })),
    zValidator('json', z.object({ userId: z.string().uuid() }).strict()),
    async (c) => {
      const oauthService = container.resolve('oauthService')
      const serverId = c.req.param('id')!
      const body = c.req.valid('json')
      const result = await oauthService.inviteToServer(c.get('actor'), serverId, body.userId)
      return c.json(result)
    },
  )

  // GET /api/oauth/servers/:id/channels — list channels
  oauthHandler.get(
    '/servers/:id/channels',
    oauthAuthMiddleware,
    oauthScopeMiddleware(['channels:read']),
    zValidator('param', z.object({ id: z.string().uuid() })),
    async (c) => {
      const oauthService = container.resolve('oauthService')
      const serverId = c.req.param('id')!
      const result = await oauthService.getChannels(c.get('actor'), serverId)
      return c.json(result)
    },
  )

  // POST /api/oauth/channels — create a channel
  oauthHandler.post(
    '/channels',
    oauthAuthMiddleware,
    oauthScopeMiddleware(['channels:write']),
    zValidator(
      'json',
      createChannelSchema
        .pick({ name: true, type: true })
        .extend({ serverId: z.string().uuid() })
        .strict(),
    ),
    async (c) => {
      const oauthService = container.resolve('oauthService')
      const body = c.req.valid('json')
      const result = await oauthService.createChannel(c.get('actor'), body)
      return c.json(result, 201)
    },
  )

  // GET /api/oauth/channels/:id/messages — get message history
  oauthHandler.get(
    '/channels/:id/messages',
    oauthAuthMiddleware,
    oauthScopeMiddleware(['messages:read']),
    zValidator(
      'query',
      z.object({
        limit: z.coerce.number().int().min(1).max(100).optional(),
        cursor: z.string().max(256).optional(),
      }),
    ),
    zValidator('param', z.object({ id: z.string().uuid() })),
    async (c) => {
      const oauthService = container.resolve('oauthService')
      const channelId = c.req.param('id')!
      const { limit, cursor } = c.req.valid('query')
      const result = await oauthService.getMessages(c.get('actor'), channelId, limit, cursor)
      return c.json(result)
    },
  )

  // POST /api/oauth/channels/:id/messages — send a message
  oauthHandler.post(
    '/channels/:id/messages',
    oauthAuthMiddleware,
    oauthScopeMiddleware(['messages:write']),
    zValidator('param', z.object({ id: z.string().uuid() })),
    zValidator('json', oauthSendMessageSchema),
    async (c) => {
      const oauthService = container.resolve('oauthService')
      const channelId = c.req.param('id')!
      const body = c.req.valid('json')
      const result = await oauthService.sendMessage(c.get('actor'), channelId, body)
      return c.json(result, 201)
    },
  )

  // GET /api/oauth/workspaces/:id — get workspace info
  oauthHandler.get(
    '/workspaces/:id',
    oauthAuthMiddleware,
    oauthScopeMiddleware(['workspaces:read']),
    zValidator('param', z.object({ id: z.string().uuid() })),
    async (c) => {
      const oauthService = container.resolve('oauthService')
      const workspaceId = c.req.param('id')!
      const result = await oauthService.getWorkspace(c.get('actor'), workspaceId)
      return c.json(result)
    },
  )

  // POST /api/oauth/bots — create a Bot
  oauthHandler.post(
    '/bots',
    oauthAuthMiddleware,
    oauthScopeMiddleware(['bots:create']),
    zValidator(
      'json',
      z
        .object({
          name: z.string().trim().min(1).max(64),
          kernelType: z.string().trim().min(1).max(50).optional(),
        })
        .strict(),
    ),
    async (c) => {
      const oauthService = container.resolve('oauthService')
      const body = c.req.valid('json')
      const result = await oauthService.createBot(c.get('actor'), body)
      return c.json(result, 201)
    },
  )

  // POST /api/oauth/bots/:id/messages — Bot sends a message
  oauthHandler.post(
    '/bots/:id/messages',
    oauthAuthMiddleware,
    oauthScopeMiddleware(['bots:manage']),
    zValidator('param', z.object({ id: z.string().uuid() })),
    zValidator('json', oauthBotSendMessageSchema),
    async (c) => {
      const oauthService = container.resolve('oauthService')
      const botId = c.req.param('id')!
      const body = c.req.valid('json')
      const result = await oauthService.sendBotMessage(c.get('actor'), botId, body)
      return c.json(result, 201)
    },
  )

  return oauthHandler
}
