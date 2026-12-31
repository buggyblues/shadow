import { zValidator } from '@hono/zod-validator'
import {
  defaultShadowWidgetOptions,
  localizeShadowWidgetDefinition,
  type ShadowWidgetDefinition,
} from '@shadowob/shared'
import { type Context, Hono } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../../bootstrap/services'
import { authMiddleware } from '../../../middleware/auth.middleware'
import type { Actor } from '../../../security/actor'
import {
  approveSpaceAppCommandSchema,
  callSpaceAppCommandSchema,
  discoverSpaceAppSchema,
  grantSpaceAppBotSchema,
  installSpaceAppFromCatalogSchema,
  installSpaceAppSchema,
  updateSpaceAppAccessPolicySchema,
} from '../validation/space-app.schema'

const widgetDataRequestSchema = z
  .object({
    options: z.record(z.string().min(1).max(80), z.string().max(120)).optional(),
  })
  .strict()

const launchEnsureChannelSchema = z
  .object({
    dedupeKey: z.string().trim().min(1).max(160),
    name: z.string().trim().min(1).max(100),
    topic: z.string().trim().max(800).optional(),
    isPrivate: z.boolean().optional().default(true),
    memberUserIds: z.array(z.string().uuid()).max(100).optional().default([]),
    syncMembers: z.boolean().optional().default(false),
  })
  .strict()

const launchCreatePollSchema = z
  .object({
    channelId: z.string().uuid(),
    question: z.string().trim().min(1).max(300),
    answers: z
      .array(
        z.object({
          text: z.string().trim().min(1).max(55),
          emoji: z.string().trim().min(1).max(80).optional(),
        }),
      )
      .min(2)
      .max(10),
    allowMultiselect: z.boolean().optional().default(false),
    durationHours: z
      .number()
      .int()
      .min(1)
      .max(32 * 24)
      .optional()
      .default(24),
    layoutType: z.literal(1).optional().default(1),
  })
  .strict()

const launchEnsureBotGrantSchema = z
  .object({
    botId: z.string().uuid(),
    permissions: z.array(z.string().trim().min(1).max(160)).min(1).max(100),
    reason: z.string().trim().max(500).optional(),
  })
  .strict()

function widgetSourceParts(sourceId: string) {
  const separator = sourceId.indexOf(':')
  if (separator <= 0 || separator === sourceId.length - 1) return null
  return { appKey: sourceId.slice(0, separator), widgetKey: sourceId.slice(separator + 1) }
}

function widgetOptions(
  definition: ShadowWidgetDefinition,
  options: Record<string, string> | undefined,
) {
  const result = { ...defaultShadowWidgetOptions(definition), ...(options ?? {}) }
  const definitions = new Map((definition.options ?? []).map((option) => [option.key, option]))
  for (const [key, value] of Object.entries(result)) {
    const option = definitions.get(key)
    if (!option || !option.choices.some((choice) => choice.value === value)) {
      throw Object.assign(new Error(`Invalid widget option: ${key}`), { status: 422 })
    }
  }
  return result
}

function widgetData(result: unknown) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null
  const record = result as Record<string, unknown>
  const data =
    record.ok === true && record.data && typeof record.data === 'object' ? record.data : record
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  if (JSON.stringify(data).length > 256 * 1024) {
    throw Object.assign(new Error('Widget data is too large'), { status: 413 })
  }
  return data as Record<string, unknown>
}

function parseJsonField(value?: string): unknown {
  if (!value?.trim()) return {}
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

function approvalPayload(error: unknown): Record<string, unknown> | null {
  if (!error || typeof error !== 'object') return null
  const candidate = error as { code?: unknown; params?: { approval?: unknown } }
  if (candidate.code !== 'SPACE_APP_COMMAND_APPROVAL_REQUIRED') return null
  const approval = candidate.params?.approval
  if (!approval || typeof approval !== 'object' || Array.isArray(approval)) return null
  return approval as Record<string, unknown>
}

async function spaceAppApprovalTargetUserId(
  container: AppContainer,
  actor: Actor,
): Promise<string | null> {
  if (actor.kind === 'system') return null
  if (actor.kind === 'bot') {
    if (actor.ownerId) return actor.ownerId
    const agentDao = container.resolve('agentDao')
    const agent =
      (actor.botId ? await agentDao.findById(actor.botId) : null) ??
      (await agentDao.findByUserId(actor.userId))
    return agent?.ownerId ?? null
  }
  return actor.userId
}

async function emitSpaceAppApprovalRequired(container: AppContainer, actor: Actor, error: unknown) {
  if (actor.kind !== 'bot') return
  const approval = approvalPayload(error)
  if (!approval) return
  const targetUserId = await spaceAppApprovalTargetUserId(container, actor)
  if (!targetUserId) return

  const requestedAt = new Date().toISOString()
  const payload = { ...approval, requestedAt }
  container.resolve('io').to(`user:${targetUserId}`).emit('space-app:approval-required', payload)
}

async function parseIntrospectionToken(c: Context) {
  const authorization = c.req.header('authorization') ?? ''
  if (authorization.toLowerCase().startsWith('bearer ')) {
    return authorization.slice(7).trim()
  }

  const contentType = c.req.header('content-type') ?? ''
  if (contentType.includes('application/x-www-form-urlencoded')) {
    const form = await c.req.parseBody()
    const token = form.token
    return typeof token === 'string' ? token : ''
  }

  const body = await c.req.json().catch(() => null)
  if (body && typeof body === 'object' && !Array.isArray(body) && 'token' in body) {
    const token = (body as { token?: unknown }).token
    return typeof token === 'string' ? token : ''
  }
  return ''
}

function parseBearerToken(c: Context) {
  const authorization = c.req.header('authorization') ?? ''
  return authorization.toLowerCase().startsWith('bearer ') ? authorization.slice(7).trim() : null
}

function bearerToken(c: Context) {
  const authorization = c.req.header('authorization') ?? ''
  return authorization.toLowerCase().startsWith('bearer ') ? authorization.slice(7).trim() : ''
}

export function createSpaceAppHandler(container: AppContainer) {
  const handler = new Hono()

  handler.get('/servers/:serverId/space-apps/:appKey/events', async (c) => {
    const spaceAppService = container.resolve('spaceAppService')
    const token = bearerToken(c)
    const { app, payload } = await spaceAppService.getEventStreamContext(
      c.req.param('serverId'),
      c.req.param('appKey'),
      token,
    )
    const origin = c.req.header('origin')
    const headers: Record<string, string> = {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    }
    if (origin && app.allowedOrigins.includes(origin)) {
      headers['Access-Control-Allow-Origin'] = origin
      headers.Vary = 'Origin'
    }

    let cleanup: (() => void) | undefined
    return c.body(
      new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder()
          let closed = false
          const signal = c.req.raw.signal
          const send = (event: string, data: unknown) => {
            if (closed) return
            try {
              controller.enqueue(
                encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
              )
            } catch {
              close()
            }
          }
          const close = () => {
            if (closed) return
            closed = true
            unsubscribe()
            clearInterval(heartbeat)
            clearTimeout(expiry)
            signal.removeEventListener('abort', close)
            try {
              controller.close()
            } catch {
              /* Client cancelled. */
            }
          }
          // Serialize authorization with delivery. Bound the queue so an idle
          // client or a slow policy lookup cannot retain unbounded work.
          let queued = 0,
            tail = Promise.resolve()
          const checked = (publish: () => void, channelId?: string | null) => {
            if (closed) return
            if (queued >= 32 || (controller.desiredSize ?? 0) < -32) return close()
            queued++
            tail = tail
              .then(async () => {
                if (closed) return
                await spaceAppService.getEventStreamContext(app.serverId, app.appKey, token)
                if (channelId) {
                  const visible = await container
                    .resolve('spaceAppAuthority')
                    .channel(app, payload.userId!, channelId)
                    .then(
                      () => true,
                      () => false,
                    )
                  if (!visible) return
                }
                publish()
              })
              .catch(close)
              .finally(() => {
                queued--
              })
          }
          const spaceAppEventBus = container.resolve('spaceAppEventBus')
          const unsubscribe = spaceAppEventBus.subscribe(app.id, (event) => {
            const { channelId, ...body } = event
            checked(() => send(body.type, body), channelId)
          })
          const heartbeat = setInterval(() => {
            checked(() => send('ping', { timestamp: new Date().toISOString() }))
          }, 10_000)
          const expiry = setTimeout(close, Math.max(0, payload.exp * 1000 - Date.now()))
          signal.addEventListener('abort', close, { once: true })
          cleanup = close
          if (signal.aborted) return close()
          send('ready', {
            type: 'space_app.events.ready',
            serverId: app.serverId,
            spaceAppId: app.id,
            appKey: app.appKey,
            timestamp: new Date().toISOString(),
          })
        },
        cancel() {
          cleanup?.()
        },
      }),
      200,
      headers,
    )
  })

  handler.post('/space-apps/commands/introspect', async (c) => {
    const spaceAppService = container.resolve('spaceAppService')
    const token = parseBearerToken(c)
    if (!token) return c.json({ active: false, error: 'missing_command_token' })
    const result = await spaceAppService.introspectCommandToken(token)
    return c.json(result)
  })

  handler.post('/servers/:serverId/space-apps/:appKey/launch/introspect', async (c) => {
    const spaceAppService = container.resolve('spaceAppService')
    const token = await parseIntrospectionToken(c)
    if (!token) return c.json({ active: false, error: 'missing_launch_token' })
    const result = await spaceAppService.introspectLaunchToken(
      c.req.param('serverId'),
      c.req.param('appKey'),
      token,
    )
    return c.json(result)
  })

  handler.get('/servers/:serverId/space-apps/:appKey/launch/members', async (c) => {
    const spaceAppService = container.resolve('spaceAppService')
    const token = await parseIntrospectionToken(c)
    if (!token) return c.json({ members: [], error: 'missing_launch_token' }, 401)
    try {
      const members = await spaceAppService.listLaunchSpaceMembers(
        c.req.param('serverId'),
        c.req.param('appKey'),
        token,
      )
      return c.json({ members })
    } catch (error) {
      const status =
        error && typeof error === 'object' && 'status' in error
          ? Number((error as { status?: unknown }).status)
          : 401
      const reason =
        error && typeof error === 'object' && 'reason' in error
          ? String((error as { reason?: unknown }).reason)
          : error instanceof Error
            ? error.message
            : 'invalid_launch_token'
      return c.json(
        { members: [], error: reason },
        (Number.isInteger(status) && status >= 400 && status < 600 ? status : 401) as 401,
      )
    }
  })

  handler.get('/servers/:serverId/space-apps/:appKey/launch/channels', async (c) => {
    const token = bearerToken(c)
    if (!token) return c.json({ channels: [], error: 'missing_launch_token' }, 401)
    const channels = await container
      .resolve('spaceAppService')
      .listLaunchChannels(c.req.param('serverId'), c.req.param('appKey'), token)
    return c.json({ channels })
  })

  handler.get('/servers/:serverId/space-apps/:appKey/launch/messages/:messageId', async (c) => {
    const token = bearerToken(c)
    if (!token) return c.json({ error: 'missing_launch_token' }, 401)
    const message = await container
      .resolve('spaceAppService')
      .getLaunchMessage(
        c.req.param('serverId'),
        c.req.param('appKey'),
        token,
        c.req.param('messageId'),
      )
    return c.json(message)
  })

  handler.post('/servers/:serverId/space-apps/:appKey/launch/channels/ensure', async (c) => {
    const token = bearerToken(c)
    if (!token) return c.json({ ok: false, error: 'missing_launch_token' }, 401)
    const parsed = launchEnsureChannelSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) {
      return c.json({ ok: false, error: 'invalid_channel', issues: parsed.error.issues }, 422)
    }
    const channel = await container
      .resolve('spaceAppService')
      .ensureLaunchChannel(c.req.param('serverId'), c.req.param('appKey'), token, parsed.data)
    return c.json(channel)
  })

  handler.post('/servers/:serverId/space-apps/:appKey/launch/polls', async (c) => {
    const token = bearerToken(c)
    if (!token) return c.json({ ok: false, error: 'missing_launch_token' }, 401)
    const parsed = launchCreatePollSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) {
      return c.json({ ok: false, error: 'invalid_poll', issues: parsed.error.issues }, 422)
    }
    const poll = await container
      .resolve('spaceAppService')
      .createLaunchPoll(c.req.param('serverId'), c.req.param('appKey'), token, parsed.data)
    return c.json(poll, 201)
  })

  handler.post('/servers/:serverId/space-apps/:appKey/launch/bot-grants/ensure', async (c) => {
    const token = bearerToken(c)
    if (!token) return c.json({ ok: false, error: 'missing_launch_token' }, 401)
    const parsed = launchEnsureBotGrantSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) {
      return c.json({ ok: false, error: 'invalid_bot_grant', issues: parsed.error.issues }, 422)
    }
    const grant = await container
      .resolve('spaceAppService')
      .ensureLaunchBotGrant(c.req.param('serverId'), c.req.param('appKey'), token, parsed.data)
    return c.json({ granted: true, grant })
  })

  handler.post('/servers/:serverId/space-apps/:appKey/launch/outbox', async (c) => {
    const spaceAppService = container.resolve('spaceAppService')
    const token = await parseIntrospectionToken(c)
    if (!token) return c.json({ ok: false, error: 'missing_launch_token' }, 401)
    const body = (await c.req.json().catch(() => ({}))) as {
      commandName?: string | null
      result?: unknown
    }
    const result = await spaceAppService.deliverLaunchOutbox(
      c.req.param('serverId'),
      c.req.param('appKey'),
      token,
      body,
    )
    return c.json(result)
  })

  handler.use('/servers/:serverId/space-apps/*', authMiddleware)
  handler.use('/servers/:serverId/space-apps', authMiddleware)
  handler.use('/servers/:serverId/widgets/*', authMiddleware)
  handler.use('/servers/:serverId/widgets', authMiddleware)

  handler.get('/servers/:serverId/widgets', async (c) => {
    const locale = c.req.query('locale') ?? c.req.header('accept-language')?.split(',')[0]
    const apps = await container
      .resolve('spaceAppService')
      .list(c.req.param('serverId'), c.get('actor'), { locale })
    return c.json(
      apps.flatMap((app) =>
        (app.manifest.widgets ?? []).map((definition) => {
          const localized = localizeShadowWidgetDefinition(definition, locale)
          return {
            sourceId: `${app.appKey}:${definition.key}`,
            provider: { id: app.appKey, name: app.name, iconUrl: app.iconUrl },
            definition: { ...localized, i18n: undefined },
          }
        }),
      ),
    )
  })

  handler.post('/servers/:serverId/widgets/:sourceId/data', async (c) => {
    const source = widgetSourceParts(c.req.param('sourceId'))
    if (!source) return c.json({ error: 'Invalid widget source' }, 404)
    const spaceAppService = container.resolve('spaceAppService')
    const app = await spaceAppService.get(c.req.param('serverId'), source.appKey, c.get('actor'))
    const definition = app.manifest.widgets?.find((widget) => widget.key === source.widgetKey)
    if (!definition) return c.json({ error: 'Widget not found' }, 404)
    const input = widgetDataRequestSchema.parse(await c.req.json().catch(() => ({})))
    const result = await spaceAppService.callCommand({
      serverIdOrSlug: c.req.param('serverId'),
      appKey: source.appKey,
      commandName: definition.data.command,
      actor: c.get('actor'),
      body: { input: widgetOptions(definition, input.options) },
    })
    const data = widgetData(result)
    if (!data) return c.json({ error: 'Widget command returned invalid data' }, 502)
    return c.json({ sourceId: c.req.param('sourceId'), data, updatedAt: new Date().toISOString() })
  })

  handler.get('/servers/:serverId/space-apps', async (c) => {
    const spaceAppService = container.resolve('spaceAppService')
    const locale = c.req.query('locale') ?? c.req.header('accept-language')?.split(',')[0]
    if (c.req.query('summary') === '1') {
      const apps = await spaceAppService.listSummaries(c.req.param('serverId'), c.get('actor'), {
        locale,
      })
      return c.json(apps)
    }
    const apps = await spaceAppService.list(c.req.param('serverId'), c.get('actor'), {
      locale,
    })
    return c.json(apps)
  })

  handler.post(
    '/servers/:serverId/space-apps',
    zValidator('json', installSpaceAppSchema),
    async (c) => {
      const spaceAppService = container.resolve('spaceAppService')
      const app = await spaceAppService.install(
        c.req.param('serverId'),
        c.get('actor'),
        c.req.valid('json'),
      )
      return c.json(app, 201)
    },
  )

  handler.post(
    '/servers/:serverId/space-apps/discover',
    zValidator('json', discoverSpaceAppSchema),
    async (c) => {
      const spaceAppService = container.resolve('spaceAppService')
      const discovery = await spaceAppService.discover(
        c.req.param('serverId'),
        c.get('actor'),
        c.req.valid('json'),
      )
      return c.json(discovery)
    },
  )

  handler.get('/servers/:serverId/space-apps/catalog', async (c) => {
    const spaceAppService = container.resolve('spaceAppService')
    const locale = c.req.query('locale') ?? c.req.header('accept-language')?.split(',')[0]
    const catalog = await spaceAppService.listCatalog(c.req.param('serverId'), c.get('actor'), {
      locale,
    })
    return c.json(catalog)
  })

  handler.post(
    '/servers/:serverId/space-apps/catalog/:catalogEntryId/install',
    zValidator('json', installSpaceAppFromCatalogSchema),
    async (c) => {
      const spaceAppService = container.resolve('spaceAppService')
      const app = await spaceAppService.installFromCatalog(
        c.req.param('serverId'),
        c.req.param('catalogEntryId'),
        c.get('actor'),
        c.req.valid('json'),
      )
      return c.json(app, 201)
    },
  )

  handler.get('/servers/:serverId/space-apps/:appKey', async (c) => {
    const spaceAppService = container.resolve('spaceAppService')
    const locale = c.req.query('locale') ?? c.req.header('accept-language')?.split(',')[0]
    const app = await spaceAppService.get(
      c.req.param('serverId'),
      c.req.param('appKey'),
      c.get('actor'),
      { locale },
    )
    return c.json(app)
  })

  handler.delete('/servers/:serverId/space-apps/:appKey', async (c) => {
    const spaceAppService = container.resolve('spaceAppService')
    const result = await spaceAppService.delete(
      c.req.param('serverId'),
      c.req.param('appKey'),
      c.get('actor'),
    )
    return c.json(result)
  })

  handler.post(
    '/servers/:serverId/space-apps/:appKey/grants',
    zValidator('json', grantSpaceAppBotSchema),
    async (c) => {
      const spaceAppService = container.resolve('spaceAppService')
      const grant = await spaceAppService.grant(
        c.req.param('serverId'),
        c.req.param('appKey'),
        c.get('actor'),
        c.req.valid('json'),
      )
      return c.json(grant, 201)
    },
  )

  handler.patch(
    '/servers/:serverId/space-apps/:appKey/access-policy',
    zValidator('json', updateSpaceAppAccessPolicySchema),
    async (c) => {
      const spaceAppService = container.resolve('spaceAppService')
      const app = await spaceAppService.updateAccessPolicy(
        c.req.param('serverId'),
        c.req.param('appKey'),
        c.get('actor'),
        c.req.valid('json'),
      )
      return c.json(app)
    },
  )

  handler.post(
    '/servers/:serverId/space-apps/:appKey/approvals',
    zValidator('json', approveSpaceAppCommandSchema),
    async (c) => {
      const spaceAppService = container.resolve('spaceAppService')
      const input = c.req.valid('json')
      const result = await spaceAppService.approveCommandAccess(
        c.req.param('serverId'),
        c.req.param('appKey'),
        c.get('actor'),
        input,
      )
      return c.json(result, 201)
    },
  )

  handler.post('/servers/:serverId/space-apps/:appKey/launch', async (c) => {
    const spaceAppService = container.resolve('spaceAppService')
    const launch = await spaceAppService.createLaunch(
      c.req.param('serverId'),
      c.req.param('appKey'),
      c.get('actor'),
    )
    return c.json(launch)
  })

  handler.get('/servers/:serverId/space-apps/:appKey/skills', async (c) => {
    const spaceAppService = container.resolve('spaceAppService')
    const skills = await spaceAppService.skills(
      c.req.param('serverId'),
      c.req.param('appKey'),
      c.get('actor'),
    )
    return c.json(skills)
  })

  handler.post('/servers/:serverId/space-apps/:appKey/commands/:commandName', async (c) => {
    const spaceAppService = container.resolve('spaceAppService')
    const contentType = c.req.header('content-type') ?? ''

    let context: unknown
    let multipart: Parameters<typeof spaceAppService.callCommand>[0]['multipart']
    if (contentType.includes('multipart/form-data')) {
      const body = await c.req.parseBody({ all: true })
      if ('task' in body) return c.json({ ok: false, error: 'invalid_command_context' }, 422)
      const fields: Record<string, string> = {}
      const files: Array<{ field: string; name: string; type: string; value: Blob }> = []
      for (const [key, raw] of Object.entries(body)) {
        const values = Array.isArray(raw) ? raw : [raw]
        for (const value of values) {
          if (value instanceof File) {
            files.push({
              field: key,
              name: value.name,
              type: value.type || 'application/octet-stream',
              value,
            })
          } else {
            fields[key] = String(value)
          }
        }
      }
      const input = parseJsonField(fields.input ?? fields.payload)
      if (input === undefined) return c.json({ ok: false, error: 'invalid_command_context' }, 422)
      context = { input, channelId: fields.channelId }
      multipart = { fields, files }
    } else {
      context = parseJsonField(await c.req.text())
    }

    const parsed = callSpaceAppCommandSchema.safeParse(context)
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_command_context' }, 422)
    const actor = c.get('actor')
    const result = await spaceAppService.callCommand({
      serverIdOrSlug: c.req.param('serverId'),
      appKey: c.req.param('appKey'),
      commandName: c.req.param('commandName'),
      actor,
      body: parsed.data,
      multipart,
      authorization: {
        onCommandApprovalRequired: (error) => emitSpaceAppApprovalRequired(container, actor, error),
      },
    })
    return c.json(result)
  })

  return handler
}
