import type { SpaceAppAuthority } from './space-app-authority'
import { type LaunchTokenPayload, parseLaunchToken, createLaunchToken } from './space-app-token'
import { createHash, randomBytes } from 'node:crypto'
import {
  SHADOW_SPACE_APP_COMMAND_COMPLETED_EVENT,
  SHADOW_SPACE_APP_PROTOCOL,
  type ShadowSpaceAppChannelMessageDelivery,
  type ShadowSpaceAppChannelMessageDeliveryError,
  type ShadowSpaceAppChannelMessageOutbox,
  type ShadowSpaceAppResultShadow,
} from '@shadowob/sdk/space-app'
import type { Logger } from 'pino'
import type { Server as SocketIOServer } from 'socket.io'
import { ZodError } from 'zod'
import type { AgentDao } from '../../agents/data/agent.dao'
import type { ChannelDao } from '../../messaging/data/channel.dao'
import type { MessageDao } from '../../messaging/data/message.dao'
import type { ServerDao } from '../../community/data/server.dao'
import type { SpaceAppDao } from '../data/space-app.dao'
import type { UserDao } from '../../identity/data/user.dao'
import type {
  SpaceAppManifest,
  SpaceAppMarketplaceI18nMetadata,
  SpaceAppMarketplaceMetadata,
} from '../../../db/schema/space-app-installations'
import type { SafeHttpClient } from '../../../infrastructure/safe-http-client'
import { validateJsonLimits } from '../../../lib/json-limits'
import { type Actor, actorUserId } from '../../../security/actor'
import { sendMessageSchema } from '../../messaging/validation/message.schema'
import {
  type ApproveSpaceAppCommandInput,
  type CallSpaceAppCommandInput,
  type CreateSpaceAppCatalogEntryInput,
  type DiscoverSpaceAppInput,
  type GrantSpaceAppBotInput,
  type InstallSpaceAppFromCatalogInput,
  type InstallSpaceAppInput,
  type SpaceAppManifestInput,
  spaceAppManifestSchema,
  type UpdateSpaceAppAccessPolicyInput,
} from '../validation/space-app.schema'
import type { ChannelService } from '../../messaging/services/channel.service'
import type { MediaService } from '../../storage/services/media.service'
import type { MessageService } from '../../messaging/message-service'
import type { PolicyService } from '../../identity/services/policy.service'
import type { PollService } from '../../messaging/services/poll.service'
import type { SpaceAppEventBus } from './space-app-event-bus'

const MANIFEST_LIMITS = {
  maxBytes: 128 * 1024,
  maxDepth: 12,
  maxObjectKeys: 1200,
  maxArrayItems: 300,
}

const COMMAND_INPUT_LIMITS = {
  maxBytes: 512 * 1024,
  maxDepth: 10,
  maxObjectKeys: 1000,
  maxArrayItems: 300,
}

const DEFAULT_COMMAND_AUTHORIZATION_WAIT_MS = process.env.NODE_ENV === 'test' ? 0 : 60_000
const DEFAULT_COMMAND_AUTHORIZATION_POLL_MS = 5_000
const DEFAULT_COMMAND_AUTHORIZATION_MAX_WAIT_MS = 60_000
const DEFAULT_INSTALLED_MANIFEST_REFRESH_TTL_MS = 5 * 60 * 1000
const DEFAULT_CATALOG_MANIFEST_REFRESH_TTL_MS = 15 * 60 * 1000

function shadowPublicBaseUrl() {
  return (process.env.OAUTH_BASE_URL ?? 'http://localhost:3000').replace(/\/+$/, '')
}

function absoluteShadowUrl(value: string | null): string | null {
  if (!value || !value.startsWith('/')) return value
  return `${shadowPublicBaseUrl()}${value}`
}

interface CommandAuthorizationWaitOptions {
  waitMs?: number
  pollMs?: number
  onCommandApprovalRequired?: (error: unknown) => void | Promise<void>
}

interface CommandAccessRequest {
  actor: Actor
  app: {
    id: string
    serverId: string
    appKey: string
    name: string
    defaultPermissions: string[]
    defaultApprovalMode: string
  }
  command: {
    name: string
    title?: string
    description?: string
    permission: string
    action: string
    dataClass: string
    approvalMode?: ApprovalMode
  }
  channelId?: string | null
}

function normalizeOrigin(value: string) {
  const url = new URL(value)
  return url.origin
}

function normalizeHostname(hostname: string) {
  return hostname.toLowerCase().replace(/^\[|\]$/g, '')
}

function isLoopbackHost(hostname: string) {
  const host = normalizeHostname(hostname)
  return host === 'localhost' || host === '127.0.0.1' || host === '::1'
}

function shouldAllowDevLoopback(url: URL) {
  return process.env.NODE_ENV !== 'production' && isLoopbackHost(url.hostname)
}

function shouldAllowDevSpaceAppHost(url: URL) {
  const host = normalizeHostname(url.hostname)
  return (
    process.env.NODE_ENV !== 'production' &&
    (isLoopbackHost(host) || host === 'host.docker.internal' || host === 'host.lima.internal')
  )
}

function shouldAllowDevDirectFetch() {
  return process.env.NODE_ENV !== 'production'
}

function isAllowlistedSpaceAppHost(url: URL) {
  const allowedHosts = (process.env.SHADOWOB_SPACE_APP_ALLOW_PRIVATE_HOSTS ?? '')
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean)
    .map((host) => {
      if (host.startsWith('http://') || host.startsWith('https://')) {
        return normalizeHostname(new URL(host).hostname)
      }
      return normalizeHostname(host.split(':')[0] ?? host)
    })
  return allowedHosts.includes(normalizeHostname(url.hostname))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function spaceAppCommandIngressPath(command: unknown) {
  if (!isRecord(command)) return null
  const ingress = command.ingress
  if (!isRecord(ingress) || typeof ingress.path !== 'string') return null
  const path = ingress.path.trim()
  return path.startsWith('/') ? path : null
}

function spaceAppCommandIngressMissingError(appKey: string, commandName: string) {
  return Object.assign(
    new Error(
      `Space App command ${appKey}/${commandName} is missing a gateway ingress. Refresh or republish the Space App manifest.`,
    ),
    { status: 409, reason: 'command_ingress_missing' },
  )
}

function errorCode(value: unknown) {
  return isRecord(value) && typeof value.code === 'string' ? value.code : null
}

function errorStatus(value: unknown) {
  return isRecord(value) && typeof value.status === 'number' ? value.status : null
}

function spaceAppTokenIntrospectionError(error: unknown, fallback: string) {
  if (isRecord(error) && typeof error.reason === 'string' && error.reason) return error.reason
  const status = errorStatus(error)
  if (status === 404) return 'space_app_not_installed'
  if (status === 401) return fallback
  return fallback
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function envDurationMs(name: string, fallback: number) {
  const raw = process.env[name]
  if (!raw) return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

function dateMs(value: Date | string | null | undefined) {
  if (!value) return 0
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime()
  return Number.isFinite(ms) ? ms : 0
}

function isRefreshDue(value: Date | string | null | undefined, ttlMs: number) {
  if (ttlMs <= 0) return true
  const ms = dateMs(value)
  return !ms || Date.now() - ms >= ttlMs
}

function safeJson(value: unknown) {
  if (value === undefined) return null
  return value
}

function hasResourceRules(value: unknown) {
  return isRecord(value) && Object.keys(value).length > 0
}

function formatZodError(error: ZodError) {
  const first = error.issues[0]
  if (!first) return 'Invalid Space App manifest'
  const path = first.path.length ? first.path.join('.') : 'manifest'
  return `Invalid Space App manifest: ${path}: ${first.message}`
}

function requireUserBoundActor(actor: Actor) {
  if (actor.kind === 'system') {
    throw Object.assign(new Error('System actor cannot manage Space Apps'), { status: 403 })
  }
  return actor.userId
}

function localeCandidates(locale?: string | null) {
  const normalized = locale?.trim()
  if (!normalized) return []
  const language = normalized.split('-')[0]
  return [
    normalized,
    normalized.replace('_', '-'),
    normalized.toLowerCase(),
    language,
    language?.toLowerCase(),
    'en',
  ].filter(
    (value, index, values): value is string => Boolean(value) && values.indexOf(value) === index,
  )
}

function mergeMarketplaceI18n(
  base: SpaceAppMarketplaceMetadata | undefined,
  override: SpaceAppMarketplaceI18nMetadata | undefined,
): SpaceAppMarketplaceMetadata | undefined {
  if (!base && !override) return undefined
  const gallery = base?.gallery?.map((item, index) => ({
    ...item,
    ...(override?.gallery?.[index]?.alt ? { alt: override.gallery[index]!.alt } : {}),
  }))
  const links = base?.links?.map((link, index) => ({
    ...link,
    ...(override?.links?.[index]?.label ? { label: override.links[index]!.label } : {}),
  }))
  return {
    ...(base ?? {}),
    ...(override?.tagline ? { tagline: override.tagline } : {}),
    ...(override?.summary ? { summary: override.summary } : {}),
    ...(override?.categories ? { categories: override.categories } : {}),
    ...(override?.supportedLanguages ? { supportedLanguages: override.supportedLanguages } : {}),
    ...(gallery ? { gallery } : {}),
    ...(links ? { links } : {}),
    ...(base?.publisher || override?.publisher
      ? {
          publisher: {
            ...(base?.publisher ?? {}),
            ...(override?.publisher?.name ? { name: override.publisher.name } : {}),
          },
        }
      : {}),
  }
}

function localizeSpaceAppManifest<TManifest extends SpaceAppManifestInput | SpaceAppManifest>(
  manifest: TManifest,
  locale?: string | null,
): TManifest {
  const i18n = manifest.i18n ?? {}
  const localized = localeCandidates(locale)
    .map((candidate) => i18n[candidate])
    .find(Boolean)
  return {
    ...manifest,
    name: localized?.name ?? manifest.name,
    description: localized?.description ?? manifest.description,
    marketplace: mergeMarketplaceI18n(manifest.marketplace, localized?.marketplace),
    help: localized?.help ? { ...(manifest.help ?? {}), ...localized.help } : manifest.help,
  }
}

function redactApp(row: Awaited<ReturnType<SpaceAppDao['findById']>>, locale?: string | null) {
  if (!row) return null
  const manifest = localizeSpaceAppManifest(row.manifest, locale)
  return {
    id: row.id,
    serverId: row.serverId,
    appKey: row.appKey,
    name: manifest.name,
    description: manifest.description ?? row.description,
    iconUrl: row.iconUrl,
    manifestUrl: row.manifestUrl,
    manifest,
    manifestVersion: row.manifestVersion ?? row.manifest.version ?? null,
    manifestUpdatedAt: row.manifestUpdatedAt,
    manifestFetchedAt: row.manifestFetchedAt,
    iframeEntry: row.iframeEntry,
    allowedOrigins: manifest.iframe?.allowedOrigins ?? row.allowedOrigins,
    apiBaseUrl: row.apiBaseUrl,
    defaultPermissions: row.defaultPermissions,
    defaultApprovalMode: row.defaultApprovalMode,
    status: row.status,
    installedByUserId: row.installedByUserId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function redactCatalogEntry(
  row: Awaited<ReturnType<SpaceAppDao['findCatalogEntryById']>>,
  locale?: string | null,
) {
  if (!row) return null
  const manifest = localizeSpaceAppManifest(row.manifest, locale)
  return {
    id: row.id,
    appKey: row.appKey,
    name: manifest.name,
    description: manifest.description ?? row.description,
    iconUrl: row.iconUrl,
    manifestUrl: row.manifestUrl,
    manifest,
    status: row.status,
    createdByUserId: row.createdByUserId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function compactStringList(values: string[] | undefined, limit = 12) {
  return [...new Set((values ?? []).map((value) => value.trim()).filter(Boolean))].slice(0, limit)
}

function catalogEntryMetadata(
  manifest: SpaceAppManifestInput | SpaceAppManifest,
  locale?: string | null,
) {
  const localizedManifest = localizeSpaceAppManifest(manifest, locale)
  const marketplace = localizedManifest.marketplace
  const gallery =
    marketplace?.gallery?.map((item) => ({
      url: item.url,
      type: item.type ?? 'image',
      alt: item.alt ?? null,
    })) ?? []
  const coverImageUrl = marketplace?.coverImageUrl ?? gallery[0]?.url ?? localizedManifest.iconUrl
  const links =
    marketplace?.links?.map((link) => ({
      label: link.label,
      url: link.url,
      type: link.type ?? 'website',
    })) ?? []

  return {
    tagline: marketplace?.tagline ?? null,
    summary:
      marketplace?.summary ??
      localizedManifest.help?.overview ??
      localizedManifest.description ??
      null,
    categories: compactStringList(marketplace?.categories, 8),
    supportedLanguages: compactStringList(marketplace?.supportedLanguages, 24),
    coverImageUrl,
    gallery,
    links,
    publisher: marketplace?.publisher
      ? {
          name: marketplace.publisher.name ?? null,
          websiteUrl: marketplace.publisher.websiteUrl ?? null,
        }
      : null,
  }
}

function catalogEntryResponse(
  row: NonNullable<Awaited<ReturnType<SpaceAppDao['findCatalogEntryById']>>>,
  serverCount = 0,
  locale?: string | null,
) {
  const manifest = localizeSpaceAppManifest(row.manifest, locale)
  return {
    ...redactCatalogEntry(row, locale)!,
    ...catalogEntryMetadata(manifest),
    commandCount: manifest.commands.length,
    skillCount: manifest.skills?.length ?? 0,
    serverCount,
  }
}

function catalogEntryMatchesQuery(
  row: NonNullable<Awaited<ReturnType<SpaceAppDao['findCatalogEntryById']>>>,
  query: string,
  locale?: string | null,
) {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return true
  const manifest = localizeSpaceAppManifest(row.manifest, locale)
  const metadata = catalogEntryMetadata(manifest)
  return [
    row.appKey,
    manifest.name,
    manifest.description,
    metadata.tagline,
    metadata.summary,
    metadata.publisher?.name,
    ...metadata.categories,
    ...metadata.supportedLanguages,
    ...row.manifest.commands.map((command) => command.title ?? command.name),
    ...(row.manifest.skills?.map((skill) => skill.name) ?? []),
  ]
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .some((value) => value.toLowerCase().includes(normalized))
}

type CatalogEntryRow = NonNullable<Awaited<ReturnType<SpaceAppDao['findCatalogEntryById']>>>

type ApprovalMode = 'none' | 'first_time' | 'every_time' | 'policy'
type CommandSubject = {
  subjectKind: 'user' | 'bot'
  subjectKey: string
  subjectUserId: string | null
  botId: string | null
}
type ChannelMessageOutbox = ShadowSpaceAppChannelMessageOutbox

const RESTRICTED_DATA_CLASSES = new Set(['financial', 'secret', 'cloud-secret'])

function optionalString(value: unknown) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function optionalRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined
}

function parseChannelMessageOutbox(value: unknown): ChannelMessageOutbox | null {
  if (!isRecord(value)) return null
  const content = optionalString(value.content)
  if (!content) return null
  return {
    content,
    ...(optionalString(value.channelId) ? { channelId: optionalString(value.channelId) } : {}),
    ...(optionalString(value.channelName)
      ? { channelName: optionalString(value.channelName) }
      : {}),
    ...(optionalRecord(value.metadata) ? { metadata: optionalRecord(value.metadata) } : {}),
    ...(optionalString(value.idempotencyKey)
      ? { idempotencyKey: optionalString(value.idempotencyKey) }
      : {}),
  }
}

function channelMessageIdempotencyFromMetadata(metadata: unknown) {
  if (!isRecord(metadata)) return null
  const custom = optionalRecord(metadata.custom)
  const spaceApp = optionalRecord(custom?.spaceAppChannelMessage)
  return optionalString(spaceApp?.idempotencyKey)
}

function withChannelMessageIdempotencyMetadata(
  metadata: Record<string, unknown> | undefined,
  idempotencyKey: string | undefined,
) {
  if (!idempotencyKey) return metadata
  const custom = optionalRecord(metadata?.custom) ?? {}
  const spaceAppChannelMessage = optionalRecord(custom.spaceAppChannelMessage) ?? {}
  return {
    ...(metadata ?? {}),
    custom: {
      ...custom,
      spaceAppChannelMessage: {
        ...spaceAppChannelMessage,
        idempotencyKey,
      },
    },
  }
}

function optionalShadowMeta(value: unknown): ShadowSpaceAppResultShadow | null {
  if (!isRecord(value)) return null
  if (value.protocol !== SHADOW_SPACE_APP_PROTOCOL) return null
  return value as unknown as ShadowSpaceAppResultShadow
}

function channelMessageListFromRecord(record: Record<string, unknown>) {
  const shadow = optionalShadowMeta(record.shadow)
  const raw = shadow?.outbox?.channelMessages ?? []
  return raw
    .map(parseChannelMessageOutbox)
    .filter((message): message is ChannelMessageOutbox => Boolean(message))
}

function collectChannelMessageOutbox(payload: unknown, depth = 0): ChannelMessageOutbox[] {
  if (depth > 4 || !isRecord(payload)) return []
  const messages = [...channelMessageListFromRecord(payload)]
  const nested = optionalRecord(payload.result)
  if (nested) messages.push(...collectChannelMessageOutbox(nested, depth + 1))
  return messages
}

function extractChannelMessageOutbox(payload: unknown) {
  if (!isRecord(payload)) return []
  const messages = collectChannelMessageOutbox(payload)

  const seen = new Set<string>()
  return messages.filter((message) => {
    const key = [message.idempotencyKey, message.channelId, message.channelName, message.content]
      .filter(Boolean)
      .join('|')
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function attachChannelMessageDeliveryResult(
  payload: Record<string, unknown>,
  deliveries: ShadowSpaceAppChannelMessageDelivery[],
  errors: ShadowSpaceAppChannelMessageDeliveryError[],
): Record<string, unknown> {
  const withDeliveryMeta = (value: Record<string, unknown>) => {
    const shadow = optionalShadowMeta(value.shadow)
    return {
      ...value,
      shadow: {
        protocol: SHADOW_SPACE_APP_PROTOCOL,
        outbox: {
          ...(shadow?.outbox ?? {}),
          ...(deliveries.length > 0 ? { channelMessageDeliveries: deliveries } : {}),
          ...(errors.length > 0 ? { channelMessageErrors: errors } : {}),
        },
      },
    }
  }
  const nested = optionalRecord(payload.result)
  if (!nested) return withDeliveryMeta(payload)
  return {
    ...withDeliveryMeta(payload),
    result: withDeliveryMeta(nested),
  }
}

function safeDefaultPermissions(manifest: {
  commands: Array<{ permission: string; action: string; dataClass: string }>
}) {
  return Array.from(
    new Set(
      manifest.commands
        .filter(
          (command) => command.action === 'read' && !RESTRICTED_DATA_CLASSES.has(command.dataClass),
        )
        .map((command) => command.permission),
    ),
  )
}

function manifestDefaultPermissions(manifest: {
  access?: { defaultPermissions?: string[] }
  commands: Array<{ permission: string; action: string; dataClass: string }>
}) {
  return manifest.access?.defaultPermissions ?? safeDefaultPermissions(manifest)
}

function manifestDefaultApprovalMode(manifest: {
  access?: { defaultApprovalMode?: ApprovalMode }
}) {
  return manifest.access?.defaultApprovalMode ?? 'none'
}

function hashOpaqueToken(token: string) {
  return createHash('sha256').update(token).digest('hex')
}

function hashManifest(manifest: unknown) {
  return createHash('sha256').update(JSON.stringify(manifest)).digest('hex')
}

function manifestTimestamp(manifest: { updatedAt?: string }) {
  return manifest.updatedAt ? new Date(manifest.updatedAt) : null
}

function manifestUrlFromApiBaseUrl(apiBaseUrl: string | null | undefined) {
  if (!apiBaseUrl) return null
  try {
    return new URL('/.well-known/space-app.json', apiBaseUrl).toString()
  } catch {
    return null
  }
}

function manifestUrlAtIframeOrigin(manifestUrl: string, iframeEntry: string | null | undefined) {
  if (!iframeEntry) return null
  try {
    const source = new URL(manifestUrl)
    const iframe = new URL(iframeEntry)
    return new URL(`${source.pathname}${source.search}`, iframe.origin).toString()
  } catch {
    return null
  }
}

function manifestAliasUrlAtIframeOrigin(
  manifestUrl: string,
  iframeEntry: string | null | undefined,
) {
  if (!iframeEntry) return null
  try {
    const pathname = new URL(manifestUrl).pathname
    const aliasPath =
      pathname === '/.well-known/shadow-app.json'
        ? '/.well-known/space-app.json'
        : pathname === '/.well-known/space-app.json'
          ? '/.well-known/shadow-app.json'
          : null
    return aliasPath ? new URL(aliasPath, new URL(iframeEntry).origin).toString() : null
  } catch {
    return null
  }
}

export class SpaceAppService {
  private readonly installedManifestRefreshes = new Map<string, Promise<unknown>>()

  constructor(
    private deps: {
      spaceAppDao: SpaceAppDao
      spaceAppAuthority: SpaceAppAuthority
      agentDao: AgentDao
      channelDao: ChannelDao
      messageDao: MessageDao
      userDao: UserDao
      spaceAppEventBus: SpaceAppEventBus
      channelService: ChannelService
      messageService: MessageService
      serverDao: ServerDao
      policyService: PolicyService
      pollService: PollService
      mediaService: MediaService
      safeHttpClient: SafeHttpClient
      io: SocketIOServer
      logger: Logger
    },
  ) {}

  private async resolveServerId(idOrSlug: string) {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrSlug)
    if (isUuid) return idOrSlug
    const server = await this.deps.serverDao.findBySlug(idOrSlug)
    if (!server) throw Object.assign(new Error('Server not found'), { status: 404 })
    return server.id
  }

  private async requireServerAdmin(actor: Actor, serverId: string) {
    await this.deps.policyService.requireServerRole(actor, serverId, 'admin')
  }

  private async requireSpaceAppManager(actor: Actor, serverId: string) {
    try {
      await this.requireServerAdmin(actor, serverId)
      return
    } catch (error) {
      const status = errorStatus(error)
      if (
        actor.kind !== 'bot' ||
        !actor.ownerId ||
        !actor.botId ||
        (status !== null && status !== 401 && status !== 403)
      ) {
        throw error
      }
    }

    await this.deps.policyService.requireServerMember(actor, serverId)
    await this.deps.policyService.requireServerRole(actor.ownerId, serverId, 'admin')
  }

  private async notifyAppInstallationChanged(input: {
    actor: Actor
    app: {
      id: string
      serverId: string
      appKey: string
      name: string
      manifestVersion?: string | null
      manifestHash?: string | null
    }
    action: 'installed' | 'updated'
  }) {
    const [server, members] = await Promise.all([
      this.deps.serverDao.findById(input.app.serverId).catch(() => null),
      this.deps.serverDao.getMembers(input.app.serverId).catch(() => []),
    ])
    const recipients = members
      .filter((member) => member.user?.id && !member.user.isBot)
      .map((member) => member.user!.id)
    const uniqueRecipients = [...new Set(recipients)]
    const payload = {
      type: `space_app.${input.action}`,
      serverId: input.app.serverId,
      serverSlug: server?.slug ?? null,
      spaceAppId: input.app.id,
      appKey: input.app.appKey,
      appName: input.app.name,
      manifestVersion: input.app.manifestVersion ?? null,
      manifestHash: input.app.manifestHash ?? null,
      installedByKind: input.actor.kind,
      installedByUserId: input.actor.kind === 'system' ? null : input.actor.userId,
      timestamp: new Date().toISOString(),
    }

    try {
      for (const userId of uniqueRecipients) {
        this.deps.io.to(`user:${userId}`).emit('space-app:list-changed', payload)
      }
    } catch (error) {
      this.deps.logger.warn(
        { error, appKey: input.app.appKey },
        'Space App list refresh event failed',
      )
    }
  }

  private async fetchManifest(manifestUrl: string) {
    const url = new URL(manifestUrl)
    const response =
      shouldAllowDevDirectFetch() || isAllowlistedSpaceAppHost(url)
        ? await fetch(manifestUrl, { redirect: 'manual' })
        : await this.deps.safeHttpClient.fetch(manifestUrl, {}, { maxRedirects: 0 })
    if (!response.ok) {
      throw Object.assign(new Error(`Manifest returned ${response.status}`), { status: 422 })
    }
    const raw = await response.text()
    if (Buffer.byteLength(raw, 'utf8') > MANIFEST_LIMITS.maxBytes) {
      throw Object.assign(new Error('Manifest is too large'), { status: 413 })
    }
    return JSON.parse(raw) as unknown
  }

  private validateManifest(input: unknown) {
    const limits = validateJsonLimits(input, MANIFEST_LIMITS)
    if (!limits.ok) throw Object.assign(new Error(limits.error), { status: 413 })
    const parsed = spaceAppManifestSchema.safeParse(input)
    if (!parsed.success) {
      throw Object.assign(new Error(formatZodError(parsed.error)), { status: 422 })
    }
    const manifest = parsed.data
    const commandNames = new Set<string>()
    if (manifest.iframe) {
      const entryOrigin = normalizeOrigin(manifest.iframe.entry)
      const allowedOrigins = manifest.iframe.allowedOrigins.map((origin) => normalizeOrigin(origin))
      if (!allowedOrigins.includes(entryOrigin)) {
        throw Object.assign(new Error('iframe.allowedOrigins must include iframe.entry origin'), {
          status: 422,
        })
      }
    }
    for (const command of manifest.commands) {
      if (commandNames.has(command.name)) {
        throw Object.assign(new Error(`Duplicate command: ${command.name}`), { status: 422 })
      }
      commandNames.add(command.name)
    }
    const allowedPermissions = new Set(manifest.commands.map((command) => command.permission))
    for (const permission of manifest.access?.defaultPermissions ?? []) {
      if (permission !== '*' && !allowedPermissions.has(permission)) {
        throw Object.assign(new Error(`Unknown default app permission: ${permission}`), {
          status: 422,
        })
      }
    }
    const widgetKeys = new Set<string>()
    for (const widget of manifest.widgets ?? []) {
      if (widgetKeys.has(widget.key)) {
        throw Object.assign(new Error(`Duplicate widget: ${widget.key}`), { status: 422 })
      }
      widgetKeys.add(widget.key)
      const command = manifest.commands.find((item) => item.name === widget.data.command)
      if (!command) {
        throw Object.assign(new Error(`Unknown widget data command: ${widget.data.command}`), {
          status: 422,
        })
      }
      if (command.action !== 'read') {
        throw Object.assign(new Error(`Widget data command must be read-only: ${command.name}`), {
          status: 422,
        })
      }
      let viewNodeCount = 0
      const visitViewNode = (node: typeof widget.view, depth: number) => {
        viewNodeCount += 1
        if (depth > 8 || viewNodeCount > 120) {
          throw Object.assign(new Error(`Widget view is too complex: ${widget.key}`), {
            status: 422,
          })
        }
        if (node.type === 'stack' || node.type === 'row' || node.type === 'grid') {
          for (const child of node.children) visitViewNode(child, depth + 1)
        }
      }
      visitViewNode(widget.view, 1)
      const minimum = widget.size.min
      const maximum = widget.size.max
      const defaultSize = widget.size.default
      if (
        (minimum &&
          (minimum.widthCells > defaultSize.widthCells ||
            minimum.heightCells > defaultSize.heightCells)) ||
        (maximum &&
          (maximum.widthCells < defaultSize.widthCells ||
            maximum.heightCells < defaultSize.heightCells))
      ) {
        throw Object.assign(new Error(`Invalid widget size bounds: ${widget.key}`), { status: 422 })
      }
      const optionKeys = new Set<string>()
      for (const option of widget.options ?? []) {
        if (optionKeys.has(option.key)) {
          throw Object.assign(new Error(`Duplicate widget option: ${widget.key}.${option.key}`), {
            status: 422,
          })
        }
        optionKeys.add(option.key)
        const choiceValues = new Set<string>()
        for (const choice of option.choices) {
          if (choiceValues.has(choice.value)) {
            throw Object.assign(
              new Error(`Duplicate widget option choice: ${widget.key}.${option.key}`),
              { status: 422 },
            )
          }
          choiceValues.add(choice.value)
        }
        if (!option.choices.some((choice) => choice.value === option.defaultValue)) {
          throw Object.assign(
            new Error(`Unknown widget option default: ${widget.key}.${option.key}`),
            { status: 422 },
          )
        }
      }
    }
    return manifest
  }

  private appFieldsFromManifest(manifest: SpaceAppManifestInput) {
    const iframeEntry = manifest.iframe?.entry ?? null
    const allowedOrigins =
      manifest.iframe?.allowedOrigins ?? (iframeEntry ? [normalizeOrigin(iframeEntry)] : [])
    return {
      name: manifest.name,
      description: manifest.description ?? null,
      iconUrl: manifest.iconUrl,
      manifest,
      manifestVersion: manifest.version ?? null,
      manifestUpdatedAt: manifestTimestamp(manifest),
      manifestFetchedAt: new Date(),
      manifestHash: hashManifest(manifest),
      iframeEntry,
      allowedOrigins,
      apiBaseUrl: manifest.api.baseUrl.replace(/\/$/, ''),
    }
  }

  private async refreshInstalledManifest<
    TApp extends NonNullable<Awaited<ReturnType<SpaceAppDao['findById']>>>,
  >(
    app: TApp,
    options: { throwOnError?: boolean; inferManifestUrl?: boolean; force?: boolean } = {},
  ) {
    const primaryManifestUrl =
      app.manifestUrl ??
      (options.inferManifestUrl ? manifestUrlFromApiBaseUrl(app.apiBaseUrl) : null)
    if (!primaryManifestUrl) return app
    const manifestUrls = Array.from(
      new Set(
        [
          primaryManifestUrl,
          manifestUrlAtIframeOrigin(primaryManifestUrl, app.iframeEntry),
          manifestAliasUrlAtIframeOrigin(primaryManifestUrl, app.iframeEntry),
        ].filter((value): value is string => Boolean(value)),
      ),
    )
    if (
      !options.force &&
      !isRefreshDue(
        app.manifestFetchedAt,
        envDurationMs(
          'SHADOWOB_SPACE_APP_MANIFEST_REFRESH_TTL_MS',
          DEFAULT_INSTALLED_MANIFEST_REFRESH_TTL_MS,
        ),
      )
    ) {
      return app
    }
    const refreshKey = [
      app.id,
      options.throwOnError ? 'strict' : 'best-effort',
      options.inferManifestUrl ? 'infer' : 'stored',
      options.force ? 'force' : 'due',
    ].join(':')
    const pending = this.installedManifestRefreshes.get(refreshKey)
    if (pending) return (await pending) as TApp

    const refresh = (async (): Promise<TApp> => {
      let manifest: SpaceAppManifestInput | null = null
      let manifestUrl = primaryManifestUrl
      let refreshError: unknown = null
      for (const candidate of manifestUrls) {
        try {
          const rawManifest = await this.fetchManifest(candidate)
          const candidateManifest = this.validateManifest(rawManifest)
          if (candidateManifest.appKey !== app.appKey) {
            throw Object.assign(new Error('Manifest appKey cannot change during app refresh'), {
              status: 422,
            })
          }
          manifest = candidateManifest
          manifestUrl = candidate
          break
        } catch (error) {
          refreshError = error
        }
      }
      if (!manifest) {
        await this.deps.spaceAppDao.markManifestFetchAttempt(app.id).catch((touchError) => {
          this.deps.logger.warn(
            { appKey: app.appKey, spaceAppId: app.id, err: touchError },
            'Space App manifest fetch timestamp update failed',
          )
        })
        if (options.throwOnError) throw refreshError
        this.deps.logger.warn(
          {
            appKey: app.appKey,
            spaceAppId: app.id,
            manifestUrls,
            err: refreshError,
          },
          'Space App manifest refresh failed',
        )
        return app
      }

      const nextFields = this.appFieldsFromManifest(manifest)
      if (
        app.manifestHash &&
        app.manifestHash === nextFields.manifestHash &&
        app.manifestUrl === manifestUrl
      ) {
        const touched = await this.deps.spaceAppDao.markManifestFetchAttempt(
          app.id,
          nextFields.manifestFetchedAt,
        )
        return (touched ?? app) as TApp
      }

      const updated = await this.deps.spaceAppDao.updateManifest(app.id, {
        ...nextFields,
        manifestUrl,
      })
      return (updated ?? app) as TApp
    })()

    this.installedManifestRefreshes.set(refreshKey, refresh)
    try {
      return await refresh
    } finally {
      if (this.installedManifestRefreshes.get(refreshKey) === refresh) {
        this.installedManifestRefreshes.delete(refreshKey)
      }
    }
  }

  private async refreshCatalogEntry<TEntry extends CatalogEntryRow>(
    row: TEntry,
    options: { throwOnError?: boolean; force?: boolean } = {},
  ) {
    if (!row.manifestUrl) return row
    if (
      !options.force &&
      !isRefreshDue(
        row.updatedAt,
        envDurationMs(
          'SHADOWOB_SPACE_APP_CATALOG_REFRESH_TTL_MS',
          DEFAULT_CATALOG_MANIFEST_REFRESH_TTL_MS,
        ),
      )
    ) {
      return row
    }
    let manifest: SpaceAppManifestInput
    try {
      const rawManifest = await this.fetchManifest(row.manifestUrl)
      manifest = this.validateManifest(rawManifest)
    } catch (error) {
      if (options.throwOnError) throw error
      this.deps.logger.warn(
        { appKey: row.appKey, catalogEntryId: row.id, manifestUrl: row.manifestUrl, err: error },
        'Space App catalog manifest refresh failed',
      )
      return row
    }
    if (manifest.appKey !== row.appKey) {
      const error = Object.assign(
        new Error('Manifest appKey cannot change during catalog refresh'),
        {
          status: 422,
        },
      )
      if (options.throwOnError) throw error
      this.deps.logger.warn({ appKey: row.appKey, catalogEntryId: row.id }, error.message)
      return row
    }
    if (hashManifest(row.manifest) === hashManifest(manifest)) return row

    const updated = await this.deps.spaceAppDao.updateCatalogEntryManifest(row.id, {
      name: manifest.name,
      description: manifest.description ?? null,
      iconUrl: manifest.iconUrl,
      manifestUrl: row.manifestUrl,
      manifest,
    })
    return (updated ?? row) as TEntry
  }

  private async refreshCatalogEntries<TEntry extends CatalogEntryRow>(rows: TEntry[]) {
    return Promise.all(rows.map((row) => this.refreshCatalogEntry(row)))
  }

  private async findFreshApp(
    serverId: string,
    appKey: string,
    options: { throwOnRefreshError?: boolean } = {},
  ) {
    const app = await this.deps.spaceAppDao.findByServerAndKey(serverId, appKey)
    if (!app) return null
    return this.refreshInstalledManifest(app, { throwOnError: options.throwOnRefreshError })
  }

  async discover(serverIdOrSlug: string, actor: Actor, input: DiscoverSpaceAppInput) {
    const serverId = await this.resolveServerId(serverIdOrSlug)
    await this.requireSpaceAppManager(actor, serverId)

    const rawManifest = input.manifest ?? (await this.fetchManifest(input.manifestUrl!))
    const manifest = this.validateManifest(rawManifest)
    const installed = await this.deps.spaceAppDao.findByServerAndKey(serverId, manifest.appKey)

    return {
      manifest,
      installed: installed ? redactApp(installed) : null,
      permissions: manifest.commands.map((command) => ({
        name: command.name,
        title: command.title ?? command.name,
        description: command.description ?? null,
        permission: command.permission,
        action: command.action,
        dataClass: command.dataClass,
        approvalMode: command.approvalMode ?? 'none',
      })),
    }
  }

  private async buildCatalogPreview(
    input: CreateSpaceAppCatalogEntryInput | DiscoverSpaceAppInput,
  ) {
    if ('sourceSpaceAppId' in input && input.sourceSpaceAppId) {
      const installedRow = await this.deps.spaceAppDao.findById(input.sourceSpaceAppId)
      const installed = installedRow
        ? await this.refreshInstalledManifest(installedRow, {
            throwOnError: true,
            inferManifestUrl: true,
            force: true,
          })
        : null
      if (!installed) {
        throw Object.assign(new Error('Installed Space App not found'), { status: 404 })
      }
      const manifest = this.validateManifest(installed.manifest)
      return {
        manifest,
        manifestUrl: input.manifestUrl ?? installed.manifestUrl ?? null,
        permissions: manifest.commands.map((command) => ({
          name: command.name,
          title: command.title ?? command.name,
          description: command.description ?? null,
          permission: command.permission,
          action: command.action,
          dataClass: command.dataClass,
          approvalMode: command.approvalMode ?? 'none',
        })),
      }
    }

    const rawManifest = input.manifest ?? (await this.fetchManifest(input.manifestUrl!))
    const manifest = this.validateManifest(rawManifest)
    return {
      manifest,
      manifestUrl: 'manifestUrl' in input ? (input.manifestUrl ?? null) : null,
      permissions: manifest.commands.map((command) => ({
        name: command.name,
        title: command.title ?? command.name,
        description: command.description ?? null,
        permission: command.permission,
        action: command.action,
        dataClass: command.dataClass,
        approvalMode: command.approvalMode ?? 'none',
      })),
    }
  }

  async refreshInstalledSpaceAppForAdmin(spaceAppId: string) {
    const app = await this.deps.spaceAppDao.findById(spaceAppId)
    if (!app) throw Object.assign(new Error('Installed Space App not found'), { status: 404 })
    return redactApp(
      await this.refreshInstalledManifest(app, {
        throwOnError: true,
        inferManifestUrl: true,
        force: true,
      }),
    )!
  }

  async refreshCatalogEntryForAdmin(catalogEntryId: string) {
    const row = await this.deps.spaceAppDao.findCatalogEntryById(catalogEntryId)
    if (!row) throw Object.assign(new Error('Space App catalog entry not found'), { status: 404 })
    if (row.manifestUrl)
      return catalogEntryResponse(
        await this.refreshCatalogEntry(row, { throwOnError: true, force: true }),
      )

    const installed = await this.deps.spaceAppDao.findLatestByAppKey(row.appKey)
    if (!installed) {
      throw Object.assign(
        new Error('Catalog entry has no manifest URL and no installed Space App source'),
        {
          status: 422,
        },
      )
    }
    const freshInstalled = await this.refreshInstalledManifest(installed, {
      throwOnError: true,
      inferManifestUrl: true,
      force: true,
    })
    const manifest = this.validateManifest(freshInstalled.manifest)
    const updated = await this.deps.spaceAppDao.updateCatalogEntryManifest(row.id, {
      name: manifest.name,
      description: manifest.description ?? null,
      iconUrl: manifest.iconUrl,
      manifestUrl: freshInstalled.manifestUrl,
      manifest,
    })
    return catalogEntryResponse(updated ?? row)
  }

  async listCatalog(
    serverIdOrSlug: string,
    actor: Actor,
    options: { locale?: string | null } = {},
  ) {
    const serverId = await this.resolveServerId(serverIdOrSlug)
    await this.deps.policyService.requireServerMember(actor, serverId)
    const [catalogRows, installedRows] = await Promise.all([
      this.deps.spaceAppDao.listCatalogEntries(),
      this.deps.spaceAppDao.listByServer(serverId),
    ])
    const freshCatalogRows = await this.refreshCatalogEntries(catalogRows)
    const installedByKey = new Map(
      installedRows.map((row) => [row.appKey, redactApp(row, options.locale)!]),
    )
    return freshCatalogRows.map((row) => ({
      ...redactCatalogEntry(row, options.locale)!,
      installed: installedByKey.get(row.appKey) ?? null,
      permissions: row.manifest.commands.map((command) => ({
        name: command.name,
        title: command.title ?? command.name,
        description: command.description ?? null,
        permission: command.permission,
        action: command.action,
        dataClass: command.dataClass,
        approvalMode: command.approvalMode ?? 'none',
      })),
    }))
  }

  async listAdminCatalog(options: { locale?: string | null } = {}) {
    const rows = await this.deps.spaceAppDao.listCatalogEntries({ includeInactive: true })
    const freshRows = await this.refreshCatalogEntries(rows)
    const installCounts = await this.deps.spaceAppDao.countInstallationsByAppKeys(
      freshRows.map((row) => row.appKey),
    )
    const serverCountByAppKey = new Map(installCounts.map((row) => [row.appKey, Number(row.count)]))
    return freshRows.map((row) =>
      catalogEntryResponse(row, serverCountByAppKey.get(row.appKey) ?? 0, options.locale),
    )
  }

  async listDiscoverCatalog(
    input: { q?: string | null; limit?: number; offset?: number; locale?: string | null } = {},
  ) {
    const rows = await this.deps.spaceAppDao.listCatalogEntries()
    const freshRows = await this.refreshCatalogEntries(rows)
    const query = input.q?.trim() ?? ''
    const matchedRows = query
      ? freshRows.filter((row) => catalogEntryMatchesQuery(row, query, input.locale))
      : freshRows
    const installCounts = await this.deps.spaceAppDao.countInstallationsByAppKeys(
      matchedRows.map((row) => row.appKey),
    )
    const serverCountByAppKey = new Map(installCounts.map((row) => [row.appKey, Number(row.count)]))
    const limit = Math.max(1, Math.min(input.limit ?? 48, 96))
    const offset = Math.max(0, input.offset ?? 0)
    const items = matchedRows
      .slice(offset, offset + limit)
      .map((row) =>
        catalogEntryResponse(row, serverCountByAppKey.get(row.appKey) ?? 0, input.locale),
      )
    return {
      apps: items,
      total: matchedRows.length,
      hasMore: offset + items.length < matchedRows.length,
    }
  }

  async getDiscoverCatalogEntry(appKey: string, options: { locale?: string | null } = {}) {
    const existing = await this.deps.spaceAppDao.findCatalogEntryByAppKey(appKey)
    if (!existing || existing.status !== 'active') {
      throw Object.assign(new Error('Space App catalog entry not found'), { status: 404 })
    }
    const row = await this.refreshCatalogEntry(existing)
    const installCounts = await this.deps.spaceAppDao.countInstallationsByAppKeys([row.appKey])
    const serverCount = Number(installCounts[0]?.count ?? 0)
    return catalogEntryResponse(row, serverCount, options.locale)
  }

  async upsertCatalogEntry(actor: Actor, input: CreateSpaceAppCatalogEntryInput) {
    const preview = await this.buildCatalogPreview(input)
    const row = await this.deps.spaceAppDao.upsertCatalogEntry({
      appKey: preview.manifest.appKey,
      name: preview.manifest.name,
      description: preview.manifest.description ?? null,
      iconUrl: preview.manifest.iconUrl,
      manifestUrl: preview.manifestUrl,
      manifest: preview.manifest,
      status: input.status ?? 'active',
      createdByUserId: actor.kind === 'system' ? null : actor.userId,
    })
    return {
      ...catalogEntryResponse(row),
      permissions: preview.permissions,
    }
  }

  async deleteCatalogEntry(id: string) {
    await this.deps.spaceAppDao.deleteCatalogEntryById(id)
    return { ok: true }
  }

  async installFromCatalog(
    serverIdOrSlug: string,
    catalogEntryId: string,
    actor: Actor,
    input: InstallSpaceAppFromCatalogInput,
  ) {
    void input
    const serverId = await this.resolveServerId(serverIdOrSlug)
    await this.requireSpaceAppManager(actor, serverId)
    const entry = await this.deps.spaceAppDao.findCatalogEntryById(catalogEntryId)
    if (!entry || entry.status !== 'active') {
      throw Object.assign(new Error('Space App catalog entry not found'), { status: 404 })
    }
    if (entry.manifestUrl) {
      return this.install(serverId, actor, { manifestUrl: entry.manifestUrl })
    }
    return this.install(serverId, actor, {
      manifest: this.validateManifest(entry.manifest),
    })
  }

  async install(serverIdOrSlug: string, actor: Actor, input: InstallSpaceAppInput) {
    const serverId = await this.resolveServerId(serverIdOrSlug)
    await this.requireSpaceAppManager(actor, serverId)

    const rawManifest = input.manifest ?? (await this.fetchManifest(input.manifestUrl!))
    const manifest = this.validateManifest(rawManifest)
    const existing = await this.deps.spaceAppDao.findByServerAndKey(serverId, manifest.appKey)
    const manifestFields = this.appFieldsFromManifest(manifest)
    const app = await this.deps.spaceAppDao.upsert({
      serverId,
      appKey: manifest.appKey,
      manifestUrl: input.manifestUrl ?? null,
      ...manifestFields,
      defaultPermissions: manifestDefaultPermissions(manifest),
      defaultApprovalMode: manifestDefaultApprovalMode(manifest),
      installedByUserId: requireUserBoundActor(actor),
    })
    await this.notifyAppInstallationChanged({
      actor,
      app,
      action: existing ? 'updated' : 'installed',
    })

    return redactApp(app)!
  }

  async createLaunch(serverIdOrSlug: string, appKey: string, actor: Actor) {
    const app = await this.get(serverIdOrSlug, appKey, actor)
    const botId = await this.actorBotId(actor)
    const ownerId = await this.actorOwnerUserId(actor, botId)
    const exp = Math.floor(Date.now() / 1000) + 600
    const launchToken = createLaunchToken({
      authority: await this.deps.spaceAppAuthority.issue(app, actor),
      serverId: app.serverId,
      spaceAppId: app.id,
      appKey: app.appKey,
      actorKind: actor.kind,
      userId: actor.kind === 'system' ? null : actor.userId,
      botId,
      ownerId,
      exp,
    })
    const eventStreamPath = `/api/servers/${encodeURIComponent(app.serverId)}/space-apps/${encodeURIComponent(
      app.appKey,
    )}/events`

    return {
      serverId: app.serverId,
      spaceAppId: app.id,
      appKey: app.appKey,
      iframeEntry: app.iframeEntry,
      allowedOrigins: app.allowedOrigins,
      mobile: app.manifest.mobile,
      launchToken,
      eventStreamPath,
      expiresIn: 600,
    }
  }

  async getEventStreamContext(serverIdOrSlug: string, appKey: string, token: string) {
    const payload = parseLaunchToken(token)
    const serverId = await this.resolveServerId(serverIdOrSlug)
    if (payload.serverId !== serverId || payload.appKey !== appKey) {
      throw Object.assign(new Error('Launch token does not match app'), {
        status: 401,
        reason: 'launch_token_app_mismatch',
      })
    }
    const app = await this.deps.spaceAppDao.findById(payload.spaceAppId)
    if (!app || app.serverId !== serverId || app.appKey !== appKey) {
      throw Object.assign(new Error('Space App installation not found'), {
        status: 404,
        reason: 'space_app_not_installed',
      })
    }
    await this.deps.spaceAppAuthority.check(app, payload)
    return {
      app: redactApp(app)!,
      payload,
    }
  }

  async introspectLaunchToken(serverIdOrSlug: string, appKey: string, token: string) {
    try {
      const { app, payload } = await this.getEventStreamContext(serverIdOrSlug, appKey, token)
      const actorProfile = payload.userId ? await this.commandActorProfile(payload.userId) : null
      return {
        active: true,
        token_type: 'Bearer',
        client_id: app.appKey,
        exp: payload.exp,
        shadow: {
          protocol: 'shadow.space-app/1',
          serverId: payload.serverId,
          spaceAppId: payload.spaceAppId,
          appKey: payload.appKey,
          actor: {
            kind: payload.actorKind ?? 'unknown',
            userId: payload.userId ?? null,
            botId: payload.botId ?? null,
            ownerId: payload.ownerId ?? null,
            ...(actorProfile ? { profile: actorProfile } : {}),
          },
        },
      }
    } catch (error) {
      return {
        active: false,
        error: spaceAppTokenIntrospectionError(error, 'invalid_launch_token'),
      }
    }
  }

  private actorFromLaunchPayload(payload: LaunchTokenPayload): Actor {
    if (payload.actorKind === 'bot' && payload.userId) {
      return {
        kind: 'bot',
        userId: payload.userId,
        botId: payload.botId ?? undefined,
        ownerId: payload.ownerId ?? undefined,
        scopes: [],
      }
    }
    if (payload.actorKind === 'pat' && payload.userId)
      return { kind: 'pat', userId: payload.userId, tokenId: payload.authority, scopes: [] }
    if (payload.actorKind === 'user' && payload.userId) {
      return {
        kind: 'user',
        userId: payload.userId,
        authMethod: 'jwt',
        scopes: [],
      }
    }
    throw Object.assign(new Error('Launch token is not bound to a user actor'), {
      status: 401,
      reason: 'launch_token_actor_missing',
    })
  }

  async listLaunchSpaceMembers(serverIdOrSlug: string, appKey: string, token: string) {
    const { payload } = await this.getEventStreamContext(serverIdOrSlug, appKey, token)
    const actor = this.actorFromLaunchPayload(payload)
    await this.deps.policyService.requireServerMember(actor, payload.serverId)
    const members = await this.deps.serverDao.getMembers(payload.serverId)
    return members.map((member) => ({
      id: member.id,
      userId: member.userId ?? member.user?.id,
      username: member.user?.username,
      displayName:
        member.nickname ?? member.user?.displayName ?? member.user?.username ?? member.user?.id,
      avatarUrl: absoluteShadowUrl(this.deps.mediaService.resolveAvatarUrl(member.user?.avatarUrl)),
      role: member.role,
      kind: member.user?.isBot ? 'bot' : 'user',
      isBot: member.user?.isBot ?? false,
    }))
  }

  async listLaunchChannels(serverIdOrSlug: string, appKey: string, token: string) {
    const { payload } = await this.getEventStreamContext(serverIdOrSlug, appKey, token)
    const actor = this.actorFromLaunchPayload(payload)
    const channels = await this.deps.channelService.getByServerIdForUser(payload.serverId, actor)
    return channels.map((channel) => ({
      id: channel.id,
      name: channel.name,
      type: channel.type,
      topic: channel.topic,
      isPrivate: channel.isPrivate,
      isArchived: channel.isArchived,
    }))
  }

  async getLaunchMessage(serverIdOrSlug: string, appKey: string, token: string, messageId: string) {
    const { payload } = await this.getEventStreamContext(serverIdOrSlug, appKey, token)
    const actor = this.actorFromLaunchPayload(payload)
    const message = await this.deps.messageDao.findById(messageId)
    if (!message) {
      throw Object.assign(new Error('Message not found'), {
        status: 404,
        reason: 'message_not_found',
      })
    }
    const access = await this.deps.policyService.requireChannelRead(actor, message.channelId)
    if (access.channel.serverId !== payload.serverId) {
      throw Object.assign(new Error('Message must belong to the current Space'), {
        status: 403,
        reason: 'cross_space_message',
      })
    }
    return this.deps.messageService.getById(messageId, actorUserId(actor))
  }

  async ensureLaunchChannel(
    serverIdOrSlug: string,
    appKey: string,
    token: string,
    input: {
      dedupeKey: string
      name: string
      topic?: string
      isPrivate?: boolean
      memberUserIds?: string[]
      syncMembers?: boolean
    },
  ) {
    const { app, payload } = await this.getEventStreamContext(serverIdOrSlug, appKey, token)
    const actor = this.actorFromLaunchPayload(payload)
    await this.deps.policyService.requireServerMember(actor, payload.serverId)
    const marker = `space-app:${app.appKey}:${input.dedupeKey}`
    const channels = await this.deps.channelDao.findByServerId(payload.serverId)
    let channel = channels.find(
      (candidate) =>
        candidate.topic?.includes(marker) ||
        (!candidate.topic?.includes('space-app:') && candidate.topic?.includes(input.dedupeKey)),
    )
    const created = !channel
    if (!channel) {
      channel = await this.deps.channelService.create(
        payload.serverId,
        {
          name: input.name,
          type: 'text',
          topic: [marker, input.topic].filter(Boolean).join(' · ').slice(0, 1024),
          isPrivate: input.isPrivate ?? true,
        },
        actor,
      )
    }
    if (!channel) throw Object.assign(new Error('Channel could not be created'), { status: 500 })

    if (!created) {
      const authorizedChannel = input.syncMembers
        ? await this.deps.policyService.requireChannelManage(actor, channel.id)
        : (await this.deps.policyService.requireChannelRead(actor, channel.id)).channel
      if (authorizedChannel.serverId !== payload.serverId) {
        throw Object.assign(new Error('Channel must belong to the current Space'), {
          status: 403,
          reason: 'cross_space_channel',
        })
      }
    }

    if (input.syncMembers) {
      const serverMembers = await this.deps.serverDao.getMembers(payload.serverId)
      const allowedUserIds = new Set(serverMembers.map((member) => member.userId))
      const requestedUserIds = input.memberUserIds ?? []
      const invalidUserIds = requestedUserIds.filter((userId) => !allowedUserIds.has(userId))
      if (invalidUserIds.length > 0) {
        throw Object.assign(new Error('Channel members must belong to the current Space'), {
          status: 422,
          reason: 'cross_space_channel_member',
        })
      }
      const desiredUserIds = new Set([...requestedUserIds, actorUserId(actor)])
      const currentMembers = await this.deps.channelService.getChannelMembers(
        channel.id,
        payload.serverId,
        { channel },
      )
      const currentUserIds = new Set(currentMembers.map((member) => member.userId))
      await Promise.all(
        [...desiredUserIds]
          .filter((userId) => !currentUserIds.has(userId))
          .map((userId) => this.deps.channelService.addMember(channel.id, userId)),
      )
      await Promise.all(
        [...currentUserIds]
          .filter((userId) => !desiredUserIds.has(userId))
          .map((userId) => this.deps.channelService.removeMember(channel.id, userId)),
      )
    }

    return { channelId: channel.id, created, name: channel.name }
  }

  async createLaunchPoll(
    serverIdOrSlug: string,
    appKey: string,
    token: string,
    input: {
      channelId: string
      question: string
      answers: Array<{ text: string; emoji?: string }>
      allowMultiselect: boolean
      durationHours: number
      layoutType: 1
    },
  ) {
    const { payload } = await this.getEventStreamContext(serverIdOrSlug, appKey, token)
    const actor = this.actorFromLaunchPayload(payload)
    const access = await this.deps.policyService.requireChannelRead(actor, input.channelId)
    if (access.channel.serverId !== payload.serverId) {
      throw Object.assign(new Error('Poll channel must belong to the current Space'), {
        status: 403,
        reason: 'cross_space_poll_channel',
      })
    }
    const message = await this.deps.pollService.create(input.channelId, actorUserId(actor), input)
    this.deps.io.to(`channel:${input.channelId}`).emit('message:new', message)
    return { channelId: input.channelId, messageId: message.id }
  }

  async ensureLaunchBotGrant(
    serverIdOrSlug: string,
    appKey: string,
    token: string,
    input: { botId: string; permissions: string[]; reason?: string },
  ) {
    const { app, payload } = await this.getEventStreamContext(serverIdOrSlug, appKey, token)
    const actor = this.actorFromLaunchPayload(payload)
    await this.deps.policyService.requireServerMember(actor, payload.serverId)
    const existing = await this.deps.spaceAppDao.findBotGrant(app.id, input.botId)
    const existingExpiresAt = existing?.expiresAt ? new Date(existing.expiresAt).getTime() : null
    const existingIsActive = existing && (!existingExpiresAt || existingExpiresAt > Date.now())
    const hasRequestedPermissions =
      existingIsActive &&
      input.permissions.every((permission) => existing.permissions.includes(permission))
    if (hasRequestedPermissions) return existing

    return this.grant(payload.serverId, appKey, actor, {
      botId: input.botId,
      permissions: input.permissions,
      mergePermissions: true,
      approvalMode: 'none',
    })
  }

  async deliverLaunchOutbox(
    serverIdOrSlug: string,
    appKey: string,
    token: string,
    input: { commandName?: string | null; result?: unknown },
  ) {
    const { payload } = await this.getEventStreamContext(serverIdOrSlug, appKey, token)
    const actor = this.actorFromLaunchPayload(payload)
    const result = isRecord(input.result) ? input.result : {}
    return this.attachChannelMessageDeliveries({
      result,
      serverId: payload.serverId,
      actor,
    })
  }

  async list(serverIdOrSlug: string, actor: Actor, options: { locale?: string | null } = {}) {
    const serverId = await this.resolveServerId(serverIdOrSlug)
    await this.deps.policyService.requireServerMember(actor, serverId)
    const rows = await this.deps.spaceAppDao.listByServer(serverId)
    return rows.map((row) => redactApp(row, options.locale)!)
  }

  async listSummaries(
    serverIdOrSlug: string,
    actor: Actor,
    options?: {
      locale?: string | null
      serverMember?: Awaited<ReturnType<PolicyService['requireServerMember']>> | null
    },
  ) {
    const serverId = await this.resolveServerId(serverIdOrSlug)
    const verifiedMember = options?.serverMember
    if (!verifiedMember || verifiedMember.serverId !== serverId) {
      await this.deps.policyService.requireServerMember(actor, serverId)
    }
    const rows = await this.deps.spaceAppDao.listSummariesByServer(serverId)
    return rows.map((row) => {
      const manifest = localizeSpaceAppManifest(row.manifest, options?.locale)
      return {
        id: row.id,
        serverId: row.serverId,
        appKey: row.appKey,
        name: manifest.name,
        iconUrl: row.iconUrl,
        status: row.status,
      }
    })
  }

  async get(
    serverIdOrSlug: string,
    appKey: string,
    actor: Actor,
    options: { locale?: string | null } = {},
  ) {
    const serverId = await this.resolveServerId(serverIdOrSlug)
    await this.deps.policyService.requireServerMember(actor, serverId)
    const app = await this.findFreshApp(serverId, appKey)
    if (!app) throw Object.assign(new Error('Space App installation not found'), { status: 404 })
    const grants = await this.deps.spaceAppDao.listBotGrants(app.id)
    return {
      ...redactApp(app, options.locale)!,
      grants,
    }
  }

  async delete(serverIdOrSlug: string, appKey: string, actor: Actor) {
    const serverId = await this.resolveServerId(serverIdOrSlug)
    await this.requireSpaceAppManager(actor, serverId)
    await this.deps.spaceAppDao.deleteByServerAndKey(serverId, appKey)
    return { ok: true }
  }

  async grant(serverIdOrSlug: string, appKey: string, actor: Actor, input: GrantSpaceAppBotInput) {
    const serverId = await this.resolveServerId(serverIdOrSlug)
    await this.requireSpaceAppManager(actor, serverId)
    const app = await this.findFreshApp(serverId, appKey)
    if (!app) throw Object.assign(new Error('Space App installation not found'), { status: 404 })

    const agent = await this.deps.agentDao.findById(input.botId)
    if (!agent) throw Object.assign(new Error('Bot not found'), { status: 404 })
    await this.deps.policyService.requireServerMember(
      {
        kind: 'bot',
        userId: agent.userId,
        botId: agent.id,
        ownerId: agent.ownerId,
        scopes: [],
      },
      serverId,
    )

    this.validateKnownPermissions(app, input.permissions)

    const existingGrant = input.mergePermissions
      ? await this.deps.spaceAppDao.findBotGrant(app.id, input.botId)
      : null
    const permissions = input.mergePermissions
      ? Array.from(new Set([...(existingGrant?.permissions ?? []), ...input.permissions]))
      : input.permissions
    const resourceRules =
      input.resourceRules ??
      (input.mergePermissions && isRecord(existingGrant?.resourceRules)
        ? existingGrant.resourceRules
        : {})
    const existingExpiresAt = existingGrant?.expiresAt ? new Date(existingGrant.expiresAt) : null
    const expiresAt = input.expiresAt
      ? new Date(input.expiresAt)
      : existingExpiresAt && existingExpiresAt.getTime() > Date.now()
        ? existingExpiresAt
        : null

    return this.deps.spaceAppDao.upsertBotGrant({
      spaceAppId: app.id,
      botId: input.botId,
      permissions,
      resourceRules,
      approvalMode: input.approvalMode ?? existingGrant?.approvalMode ?? 'none',
      createdByUserId: requireUserBoundActor(actor),
      expiresAt,
    })
  }

  private validateKnownPermissions(
    app: { manifest: { commands: Array<{ permission: string }> } },
    permissions: string[],
  ) {
    const allowedPermissions = new Set(app.manifest.commands.map((command) => command.permission))
    for (const permission of permissions) {
      if (permission === '*' || allowedPermissions.has(permission)) continue
      throw Object.assign(new Error(`Unknown app permission: ${permission}`), { status: 422 })
    }
  }

  async updateAccessPolicy(
    serverIdOrSlug: string,
    appKey: string,
    actor: Actor,
    input: UpdateSpaceAppAccessPolicyInput,
  ) {
    const serverId = await this.resolveServerId(serverIdOrSlug)
    await this.requireSpaceAppManager(actor, serverId)
    const app = await this.findFreshApp(serverId, appKey)
    if (!app) throw Object.assign(new Error('Space App installation not found'), { status: 404 })
    this.validateKnownPermissions(app, input.defaultPermissions)

    const updated = await this.deps.spaceAppDao.updateAccessPolicy(app.id, {
      defaultPermissions: input.defaultPermissions,
      defaultApprovalMode: input.defaultApprovalMode ?? 'none',
    })
    if (!updated)
      throw Object.assign(new Error('Space App installation not found'), { status: 404 })
    return {
      ...redactApp(updated)!,
      grants: await this.deps.spaceAppDao.listBotGrants(updated.id),
    }
  }

  async approveCommandAccess(
    serverIdOrSlug: string,
    appKey: string,
    actor: Actor,
    input: ApproveSpaceAppCommandInput,
  ) {
    const serverId = await this.resolveServerId(serverIdOrSlug)
    await this.deps.policyService.requireServerMember(actor, serverId)
    const app = await this.findFreshApp(serverId, appKey)
    if (!app) throw Object.assign(new Error('Space App installation not found'), { status: 404 })
    const command = app.manifest.commands.find((item) => item.name === input.commandName)
    if (!command) throw Object.assign(new Error('Space App command not found'), { status: 404 })
    const restricted = RESTRICTED_DATA_CLASSES.has(command.dataClass)
    if (restricted) await this.requireServerAdmin(actor, serverId)

    let subject: CommandSubject
    if (input.botId) {
      const approverUserId = requireUserBoundActor(actor)
      const agent = await this.deps.agentDao.findById(input.botId)
      if (!agent) throw Object.assign(new Error('Bot not found'), { status: 404 })
      await this.deps.policyService.requireServerMember(
        {
          kind: 'bot',
          userId: agent.userId,
          botId: agent.id,
          ownerId: agent.ownerId,
          scopes: [],
        },
        serverId,
      )
      if (agent.ownerId !== approverUserId) {
        await this.requireServerAdmin(actor, serverId)
      }
      subject = {
        subjectKind: 'bot',
        subjectKey: agent.id,
        subjectUserId: agent.userId,
        botId: agent.id,
      }
    } else {
      if (actor.kind === 'bot') {
        throw Object.assign(new Error('Bot command approval must be confirmed by a person'), {
          status: 403,
        })
      }
      subject = {
        subjectKind: 'user',
        subjectKey: requireUserBoundActor(actor),
        subjectUserId: requireUserBoundActor(actor),
        botId: null,
      }
    }

    const approvalMode = command.approvalMode ?? (app.defaultApprovalMode as ApprovalMode) ?? 'none'
    const expiresAt =
      input.remember === false || approvalMode === 'every_time'
        ? new Date(Date.now() + 10 * 60 * 1000)
        : null
    const consent = await this.deps.spaceAppDao.upsertCommandConsent({
      authority: await this.deps.spaceAppAuthority.consent(
        app.id,
        subject.subjectUserId!,
        requireUserBoundActor(actor),
      ),
      spaceAppId: app.id,
      serverId,
      appKey: app.appKey,
      command: command.name,
      permission: command.permission,
      subjectKind: subject.subjectKind,
      subjectKey: subject.subjectKey,
      subjectUserId: subject.subjectUserId,
      botId: subject.botId,
      grantedByUserId: requireUserBoundActor(actor),
      approvalMode:
        input.remember === false
          ? 'every_time'
          : approvalMode === 'none'
            ? 'first_time'
            : approvalMode,
      expiresAt,
    })

    return {
      ok: true,
      consent: {
        id: consent.id,
        spaceAppId: consent.spaceAppId,
        appKey: consent.appKey,
        command: consent.command,
        permission: consent.permission,
        subjectKind: consent.subjectKind,
        subjectUserId: consent.subjectUserId,
        botId: consent.botId,
        expiresAt: consent.expiresAt,
      },
    }
  }

  private async actorBotId(actor: Actor) {
    if (actor.kind !== 'bot') return null
    if (actor.botId) return actor.botId
    const agent = await this.deps.agentDao.findByUserId(actor.userId)
    return agent?.id ?? null
  }

  private async actorOwnerUserId(actor: Actor, botId?: string | null) {
    if (actor.kind !== 'bot') return null
    if (actor.ownerId) return actor.ownerId
    const agent =
      (botId ? await this.deps.agentDao.findById(botId) : null) ??
      (await this.deps.agentDao.findByUserId(actor.userId))
    return agent?.ownerId ?? null
  }

  private async spaceAppResourceContext(serverId: string) {
    const members = await this.deps.serverDao.getMembers(serverId)
    const bots = members.flatMap((member) => {
      if (!member.bot?.id || !member.user) return []
      const description = optionalString(member.bot.config?.description)
      return [
        {
          botId: member.bot.id,
          userId: member.user.id,
          username: member.user.username,
          displayName: member.user.displayName ?? member.user.username ?? member.bot.id,
          description: description ? description.slice(0, 1000) : null,
          avatarUrl: absoluteShadowUrl(
            this.deps.mediaService.resolveAvatarUrl(member.user.avatarUrl),
          ),
          ownerId: member.bot.ownerId ?? null,
          status: member.user.status,
          botStatus: member.bot.status,
        },
      ]
    })
    return { bots }
  }

  private async createCommandBearerToken(input: {
    authority: string
    oneTimeApproval: string | null
    actor: Actor
    serverId: string
    spaceAppId: string
    appKey: string
    command: string
    permission: string
    action: string
    dataClass: string
    channelId: string | null
    botId?: string | null
    ownerId?: string | null
  }) {
    if (input.actor.kind === 'system') {
      throw Object.assign(new Error('System actor cannot call Space Apps'), { status: 403 })
    }
    const botId = input.botId ?? (await this.actorBotId(input.actor))
    const ownerId =
      input.ownerId ??
      (input.actor.kind === 'bot' ? await this.actorOwnerUserId(input.actor, botId) : null)
    const token = `sat_cmd_v1_${randomBytes(32).toString('base64url')}`
    await this.deps.spaceAppDao.createCommandToken(
      {
        authority: input.authority,
        tokenHash: hashOpaqueToken(token),
        scopes: [input.permission],
        userId: input.actor.userId,
        serverId: input.serverId,
        spaceAppId: input.spaceAppId,
        appKey: input.appKey,
        command: input.command,
        actorKind: input.actor.kind,
        botId,
        ownerId,
        channelId: input.channelId,
        permission: input.permission,
        action: input.action,
        dataClass: input.dataClass,
        expiresAt: new Date(Date.now() + 5 * 60 * 1000),
      },
      input.oneTimeApproval,
    )
    return token
  }

  private permissionsInclude(permissions: string[] | null | undefined, permission: string) {
    return Boolean(permissions?.includes('*') || permissions?.includes(permission))
  }

  private async commandSubject(actor: Actor): Promise<CommandSubject> {
    if (actor.kind === 'system') {
      throw Object.assign(new Error('System actor cannot call Space Apps'), { status: 403 })
    }
    if (actor.kind === 'bot') {
      const botId = await this.actorBotId(actor)
      if (!botId) {
        throw Object.assign(new Error('Bot actor is missing Bot identity'), { status: 403 })
      }
      return {
        subjectKind: 'bot',
        subjectKey: botId,
        subjectUserId: actor.userId,
        botId,
      }
    }
    return {
      subjectKind: 'user',
      subjectKey: actor.userId,
      subjectUserId: actor.userId,
      botId: null,
    }
  }

  private commandApprovalRequired(input: {
    app: {
      serverId: string
      id: string
      appKey: string
      name: string
    }
    command: {
      name: string
      title?: string
      description?: string
      permission: string
      action: string
      dataClass: string
    }
    actor: Actor
    subject: CommandSubject
    approvalMode: ApprovalMode
    reason: 'not_default' | 'first_time' | 'every_time' | 'restricted' | 'policy'
    channelId?: string | null
  }) {
    return Object.assign(new Error('Space App command approval required'), {
      status: 428,
      code: 'SPACE_APP_COMMAND_APPROVAL_REQUIRED',
      params: {
        approval: {
          serverId: input.app.serverId,
          spaceAppId: input.app.id,
          appKey: input.app.appKey,
          appName: input.app.name,
          commandName: input.command.name,
          commandTitle: input.command.title ?? input.command.name,
          commandDescription: input.command.description ?? null,
          permission: input.command.permission,
          action: input.command.action,
          dataClass: input.command.dataClass,
          actorKind: input.actor.kind,
          subjectKind: input.subject.subjectKind,
          botId: input.subject.botId,
          approvalMode: input.approvalMode,
          reason: input.reason,
          channelId: input.channelId ?? null,
        },
      },
    })
  }

  private async requireCommandAccess(input: CommandAccessRequest) {
    const subject = await this.commandSubject(input.actor)
    const defaultAllowed = this.permissionsInclude(
      input.app.defaultPermissions,
      input.command.permission,
    )
    let explicitBotGrantAllows = false
    let grantApprovalMode: ApprovalMode | null = null
    let grantHasResourceRules = false

    if (subject.subjectKind === 'bot') {
      const grant = await this.deps.spaceAppDao.findBotGrant(input.app.id, subject.botId!)
      if (grant?.expiresAt && new Date() > grant.expiresAt) {
        throw Object.assign(new Error('Bot app grant expired'), { status: 403 })
      }
      explicitBotGrantAllows = this.permissionsInclude(grant?.permissions, input.command.permission)
      grantHasResourceRules = explicitBotGrantAllows && hasResourceRules(grant?.resourceRules)
      grantApprovalMode = explicitBotGrantAllows
        ? ((grant!.approvalMode as ApprovalMode | null) ?? 'none')
        : null
    }

    const baseAllowed =
      subject.subjectKind === 'bot' ? defaultAllowed || explicitBotGrantAllows : defaultAllowed

    const restricted = RESTRICTED_DATA_CLASSES.has(input.command.dataClass)
    const manifestApprovalMode = (input.command.approvalMode ??
      (input.app.defaultApprovalMode as ApprovalMode) ??
      'none') as ApprovalMode
    let approvalMode = grantApprovalMode ?? manifestApprovalMode

    let reason: 'not_default' | 'first_time' | 'every_time' | 'restricted' | 'policy' = 'first_time'
    if (restricted && approvalMode === 'none') {
      approvalMode = 'first_time'
      reason = 'restricted'
    } else if (!baseAllowed && approvalMode === 'none') {
      approvalMode = 'first_time'
      reason = 'not_default'
    } else if (approvalMode === 'every_time') {
      reason = 'every_time'
    } else if (approvalMode === 'policy') {
      reason = 'policy'
      approvalMode = 'every_time'
    }
    if (grantHasResourceRules && approvalMode !== 'every_time') {
      reason = 'policy'
      approvalMode = 'every_time'
    }

    if (baseAllowed && approvalMode === 'none') {
      return { subject, approvalMode, transientConsentId: null }
    }

    const consent = await this.deps.spaceAppDao.findCommandConsent({
      spaceAppId: input.app.id,
      command: input.command.name,
      subjectKind: subject.subjectKind,
      subjectKey: subject.subjectKey,
    })
    const consentValid =
      consent &&
      !consent.consumedAt &&
      consent.permission === input.command.permission &&
      consent.subjectUserId === subject.subjectUserId &&
      !!consent.authority &&
      consent.authority ===
        (await this.deps.spaceAppAuthority.consent(
          input.app.id,
          subject.subjectUserId!,
          consent.grantedByUserId,
        )) &&
      (!consent.expiresAt || consent.expiresAt.getTime() > Date.now())
    if (!consentValid) {
      throw this.commandApprovalRequired({
        app: input.app,
        command: input.command,
        actor: input.actor,
        subject,
        approvalMode,
        reason,
        channelId: input.channelId ?? null,
      })
    }

    return {
      subject,
      approvalMode,
      transientConsentId:
        approvalMode === 'every_time' || consent.approvalMode === 'every_time' ? consent.id : null,
    }
  }

  private async requireCommandAccessWithAuthorizationWait(
    input: CommandAccessRequest,
    options?: CommandAuthorizationWaitOptions,
  ) {
    try {
      return await this.requireCommandAccess(input)
    } catch (error) {
      if (!this.isCommandApprovalRequiredError(error)) throw error
      return this.waitForAuthorization({
        initialError: error,
        options,
        isPendingError: (candidate) => this.isCommandApprovalRequiredError(candidate),
        retry: () => this.requireCommandAccess(input),
        onRequired: options?.onCommandApprovalRequired,
      })
    }
  }

  private commandUrl(baseUrl: string, path: string) {
    return new URL(path.replace(/^\/+/u, ''), `${baseUrl.replace(/\/$/, '')}/`)
  }

  private async fetchCommand(url: URL, init: RequestInit) {
    if (
      shouldAllowDevLoopback(url) ||
      shouldAllowDevSpaceAppHost(url) ||
      isAllowlistedSpaceAppHost(url)
    ) {
      return fetch(url, { ...init, redirect: 'manual' })
    }
    return this.deps.safeHttpClient.fetch(url.toString(), init, { maxRedirects: 0 })
  }

  private authorizationWaitOptions(options?: CommandAuthorizationWaitOptions) {
    const defaultWaitMs = envDurationMs(
      'SHADOWOB_SPACE_APP_AUTHORIZATION_WAIT_MS',
      DEFAULT_COMMAND_AUTHORIZATION_WAIT_MS,
    )
    const maxWaitMs = envDurationMs(
      'SHADOWOB_SPACE_APP_AUTHORIZATION_MAX_WAIT_MS',
      DEFAULT_COMMAND_AUTHORIZATION_MAX_WAIT_MS,
    )
    return {
      waitMs: Math.min(Math.max(0, options?.waitMs ?? defaultWaitMs), maxWaitMs),
      pollMs: Math.max(1, options?.pollMs ?? DEFAULT_COMMAND_AUTHORIZATION_POLL_MS),
    }
  }

  private async waitForAuthorization<TResult>(input: {
    initialError: unknown
    options?: CommandAuthorizationWaitOptions
    isPendingError: (error: unknown) => boolean
    retry: () => Promise<TResult>
    onRequired?: (error: unknown) => void | Promise<void>
  }) {
    // Product contract: Space App commands from the iframe or shadow-cli wait briefly for
    // human/bridge authorization so the original command can continue after approval.
    const { waitMs, pollMs } = this.authorizationWaitOptions(input.options)
    if (waitMs <= 0) throw input.initialError

    if (input.onRequired) {
      try {
        await input.onRequired(input.initialError)
      } catch (error) {
        this.deps.logger.warn({ error }, 'Space App authorization request failed')
      }
    }

    const deadline = Date.now() + waitMs
    let lastError = input.initialError
    while (Date.now() < deadline) {
      await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())))
      try {
        return await input.retry()
      } catch (error) {
        if (!input.isPendingError(error)) throw error
        lastError = error
      }
    }
    throw lastError
  }

  private isCommandApprovalRequiredError(error: unknown) {
    return errorCode(error) === 'SPACE_APP_COMMAND_APPROVAL_REQUIRED'
  }

  private async resolveChannelMessageTarget(
    serverId: string,
    actor: Actor,
    message: ChannelMessageOutbox,
  ) {
    let channelId = message.channelId
    if (!channelId) {
      const name = message.channelName?.trim().toLowerCase()
      if (!name) return null
      const channels = await this.deps.channelDao.findByServerId(serverId)
      channelId = channels.find((channel) => channel.name.toLowerCase() === name)?.id
    }
    if (!channelId) return null
    // Check membership before the idempotency lookup, which reads recent messages.
    const { channel } = await this.deps.policyService.requireChannelRead(actor, channelId)
    if (channel.serverId !== serverId || channel.kind !== 'server' || channel.isArchived)
      return null
    return channel
  }

  private async findMessageByChannelMessageIdempotencyKey(
    channelId: string,
    idempotencyKey?: string,
  ) {
    const key = idempotencyKey?.trim()
    if (!key) return null
    const recent = await this.deps.messageDao.findByChannelId(channelId, 100)
    return (
      recent.messages.find(
        (message) => channelMessageIdempotencyFromMetadata(message.metadata) === key,
      ) ?? null
    )
  }

  private async attachChannelMessageDeliveries(input: {
    result: Record<string, unknown>
    serverId: string
    actor: Actor
  }) {
    const messages = extractChannelMessageOutbox(input.result)
    if (messages.length === 0) return input.result
    if (input.actor.kind === 'system') {
      const errors = messages.map((message) => ({
        ...(message.channelId ? { channelId: message.channelId } : {}),
        ...(message.channelName ? { channelName: message.channelName } : {}),
        ...(message.idempotencyKey ? { idempotencyKey: message.idempotencyKey } : {}),
        error: 'System actor cannot send channel messages',
      }))
      return attachChannelMessageDeliveryResult(input.result, [], errors)
    }

    const deliveries: ShadowSpaceAppChannelMessageDelivery[] = []
    const errors: ShadowSpaceAppChannelMessageDeliveryError[] = []
    for (const message of messages) {
      try {
        const parsed = sendMessageSchema.safeParse({
          content: message.content,
          metadata: withChannelMessageIdempotencyMetadata(message.metadata, message.idempotencyKey),
        })
        if (!parsed.success) throw new Error('Invalid channel message')
        const channel = await this.resolveChannelMessageTarget(input.serverId, input.actor, message)
        if (!channel) {
          throw Object.assign(new Error('Channel message target was not found in this server'), {
            status: 404,
          })
        }
        const existing = await this.findMessageByChannelMessageIdempotencyKey(
          channel.id,
          message.idempotencyKey,
        )
        if (existing) {
          deliveries.push({
            channelId: channel.id,
            messageId: existing.id,
            ...(message.idempotencyKey ? { idempotencyKey: message.idempotencyKey } : {}),
          })
          continue
        }
        const created = await this.deps.messageService.send(
          channel.id,
          input.actor.userId,
          parsed.data,
        )
        deliveries.push({
          channelId: channel.id,
          messageId: created.id,
          ...(message.idempotencyKey ? { idempotencyKey: message.idempotencyKey } : {}),
        })
        this.deps.io.to(`channel:${channel.id}`).emit('message:new', created)
      } catch (err) {
        errors.push({
          ...(message.channelId ? { channelId: message.channelId } : {}),
          ...(message.channelName ? { channelName: message.channelName } : {}),
          ...(message.idempotencyKey ? { idempotencyKey: message.idempotencyKey } : {}),
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    return attachChannelMessageDeliveryResult(input.result, deliveries, errors)
  }

  async callCommand(input: {
    serverIdOrSlug: string
    appKey: string
    commandName: string
    actor: Actor
    body: CallSpaceAppCommandInput
    multipart?: {
      fields: Record<string, string>
      files: Array<{ field: string; name: string; type: string; value: Blob }>
    }
    authorization?: CommandAuthorizationWaitOptions
  }) {
    const serverId = await this.resolveServerId(input.serverIdOrSlug)
    await this.deps.policyService.requireServerMember(input.actor, serverId)
    let app = await this.findFreshApp(serverId, input.appKey)
    if (!app) throw Object.assign(new Error('Space App installation not found'), { status: 404 })
    let command = app.manifest.commands.find((item) => item.name === input.commandName)
    let commandPath = spaceAppCommandIngressPath(command)
    if (!command || !commandPath) {
      app = await this.refreshInstalledManifest(app, {
        throwOnError: Boolean(command && !commandPath),
        force: true,
        inferManifestUrl: true,
      })
      command = app.manifest.commands.find((item) => item.name === input.commandName)
      commandPath = spaceAppCommandIngressPath(command)
    }
    if (!command) throw Object.assign(new Error('Space App command not found'), { status: 404 })
    if (!commandPath) throw spaceAppCommandIngressMissingError(app.appKey, command.name)
    if (input.multipart) {
      if (command.input !== 'multipart' && command.binary?.supported !== true) {
        throw Object.assign(new Error('Space App command does not accept multipart input'), {
          status: 415,
        })
      }
    }
    const authority = await this.deps.spaceAppAuthority.issue(
      app,
      input.actor,
      input.body.channelId,
    )
    const commandAccess = await this.requireCommandAccessWithAuthorizationWait(
      {
        actor: input.actor,
        app,
        command,
        channelId: input.body.channelId ?? null,
      },
      input.authorization,
    )
    const jsonLimits = validateJsonLimits(safeJson(input.body.input), COMMAND_INPUT_LIMITS)
    if (!jsonLimits.ok) throw Object.assign(new Error(jsonLimits.error), { status: 413 })

    const botId = await this.actorBotId(input.actor)
    const ownerId = await this.actorOwnerUserId(input.actor, botId)
    const url = this.commandUrl(app.apiBaseUrl, commandPath)
    const verify = async () => {
      if (
        (await this.deps.spaceAppAuthority.issue(app, input.actor, input.body.channelId)) !==
        authority
      )
        throw Object.assign(new Error('Space App authorization changed'), { status: 403 })
    }
    // The user may have left the Space while the caller waited for approval.
    await verify()
    const headers: Record<string, string> = {
      Authorization: `Bearer ${await this.createCommandBearerToken({
        authority,
        oneTimeApproval: commandAccess.transientConsentId,
        actor: input.actor,
        serverId,
        spaceAppId: app.id,
        appKey: app.appKey,
        command: command.name,
        permission: command.permission,
        action: command.action,
        dataClass: command.dataClass,
        channelId: input.body.channelId ?? null,
        botId,
        ownerId,
      })}`,
    }

    let body: BodyInit
    if (input.multipart) {
      const form = new FormData()
      form.set('input', JSON.stringify(input.body.input ?? {}))
      for (const [key, value] of Object.entries(input.multipart.fields)) form.set(key, value)
      for (const file of input.multipart.files) form.set(file.field, file.value, file.name)
      body = form
    } else {
      const payload = Buffer.from(
        JSON.stringify({
          input: input.body.input ?? {},
        }),
      )
      headers['Content-Type'] = 'application/json'
      body = payload
    }

    const response = await this.fetchCommand(url, {
      method: 'POST',
      headers,
      body,
    })

    if (!response.ok) {
      const text = await response.text().catch(() => '')
      this.deps.logger.warn(
        { status: response.status, appKey: app.appKey },
        'Space App command failed',
      )
      throw Object.assign(new Error(text || `Space App command failed with ${response.status}`), {
        status: response.status,
      })
    }

    const publish = () =>
      this.deps.spaceAppEventBus.publish({
        type: SHADOW_SPACE_APP_COMMAND_COMPLETED_EVENT,
        serverId,
        spaceAppId: app.id,
        appKey: app.appKey,
        ...(input.body.channelId ? { channelId: input.body.channelId } : {}),
        command: command.name,
        actorKind: input.actor.kind,
        action: command.action,
        dataClass: command.dataClass,
        timestamp: new Date().toISOString(),
      })
    const contentType = response.headers.get('content-type') ?? ''
    if (!contentType.includes('application/json')) {
      const buffer = Buffer.from(await response.arrayBuffer())
      await verify()
      publish()
      return {
        type: 'binary',
        contentType: contentType || 'application/octet-stream',
        filename: response.headers.get('content-disposition') ?? null,
        size: buffer.byteLength,
        dataBase64: buffer.toString('base64'),
      }
    }

    const result = (await response.json()) as unknown
    // Never post an upstream outbox after the original credential was withdrawn.
    await verify()
    if (!isRecord(result)) {
      publish()
      return { ok: true, result }
    }
    const deliveredResult = await this.attachChannelMessageDeliveries({
      result,
      serverId,
      actor: input.actor,
    })
    publish()
    return deliveredResult
  }

  async introspectCommandToken(token: string) {
    const payload = await this.deps.spaceAppDao.findCommandTokenByHash(hashOpaqueToken(token))
    if (!payload) return { active: false, error: 'invalid_command_token' }
    if (payload.expiresAt.getTime() <= Date.now()) {
      return { active: false, error: 'command_token_expired' }
    }
    const app = await this.deps.spaceAppDao.findById(payload.spaceAppId)
    if (!app) return { active: false, error: 'space_app_not_installed' }
    if (
      payload.serverId !== app.serverId ||
      payload.spaceAppId !== app.id ||
      payload.appKey !== app.appKey
    ) {
      return { active: false, error: 'command_token_app_mismatch' }
    }

    try {
      await this.deps.spaceAppAuthority.check(app, payload)
    } catch {
      return { active: false, error: 'command_token_revoked' }
    }
    const actorProfile = payload.userId ? await this.commandActorProfile(payload.userId) : null
    const resources = await this.spaceAppResourceContext(app.serverId)

    return {
      active: true,
      token_type: 'Bearer',
      iss: 'shadow',
      aud: 'shadow:space_app',
      sub:
        payload.actorKind === 'bot' && payload.botId
          ? `bot:${payload.botId}`
          : `user:${payload.userId}`,
      scope: payload.scopes.join(' '),
      client_id: app.appKey,
      exp: Math.floor(payload.expiresAt.getTime() / 1000),
      iat: Math.floor(payload.createdAt.getTime() / 1000),
      shadow: {
        protocol: 'shadow.space-app/1',
        serverId: app.serverId,
        spaceAppId: app.id,
        appKey: app.appKey,
        command: payload.command,
        actor: {
          kind: payload.actorKind,
          userId: payload.userId,
          botId: payload.botId ?? null,
          ownerId: payload.ownerId ?? null,
          profile: actorProfile,
        },
        channelId: payload.channelId ?? null,
        resources,
        permission: payload.permission,
        action: payload.action,
        dataClass: payload.dataClass,
      },
    }
  }

  private async commandActorProfile(userId: string) {
    const user = await this.deps.userDao.findById(userId)
    if (!user) return null
    return {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      avatarUrl: absoluteShadowUrl(this.deps.mediaService.resolveAvatarUrl(user.avatarUrl)),
    }
  }

  async skills(serverIdOrSlug: string, appKey: string, actor: Actor) {
    const app = await this.get(serverIdOrSlug, appKey, actor)
    const manifest = app.manifest
    const realtimeHelp = manifest.realtime
      ? [
          '',
          'Realtime:',
          manifest.realtime.subscribe?.help
            ? `- Subscribe: ${manifest.realtime.subscribe.help}`
            : '- Subscribe with `shadowob space-app events <appKey> --server "<server>" --json`.',
          manifest.realtime.publish?.help ? `- Publish: ${manifest.realtime.publish.help}` : '',
          manifest.realtime.stateSync?.help
            ? `- State sync: ${manifest.realtime.stateSync.help}`
            : '',
        ].filter(Boolean)
      : []
    const binaryHelp = manifest.binary?.supported
      ? [
          '',
          'Binary uploads:',
          '- This app accepts arbitrary binary uploads. Do not infer a file type or size allowlist from the manifest.',
          '- Use `shadowob space-app call <appKey> <command> --server "<server>" --file "<path>" --json-input \'<input-json>\' --json` for commands whose help says they accept files.',
        ]
      : []
    const lines = [
      `# ${manifest.name} Space App Skill`,
      '',
      `Use when working with ${manifest.name} resources inside this Shadow server.`,
      `Installed server id: ${app.serverId}`,
      ...(manifest.help?.overview ? ['', manifest.help.overview] : []),
      '',
      'Always call through the Shadow CLI:',
      '',
      '```bash',
      `shadowob space-app call ${manifest.appKey} <command> --server "${app.serverId}" --channel-id "<current-channel-id>" --json-input '<raw-command-input-json>' --json`,
      '```',
      '',
      'The `--json-input` value is the raw command input object, for example `{"title":"Example","priority":"high"}`. The CLI wraps the HTTP request for you.',
      'Use `shadowob space-app call <appKey> <command> --server "<server>" --help` only when the command list is not enough; command schemas and examples are disclosed there.',
      '',
      'Do not call this Space App through curl, fetch, raw HTTP routes, or the JavaScript SDK. Use `shadowob space-app call` so Shadow can apply the Space App identity, grant, and command policy path consistently.',
      'If the CLI says command approval is required, do not send a chat form or approve it yourself. Shadow will show the approval popup to a person; wait for that person to confirm before retrying.',
      ...binaryHelp,
      ...realtimeHelp,
      '',
      'Available commands:',
      ...manifest.commands.map(
        (command) =>
          `- ${manifest.appKey} ${command.name}: ${command.help?.summary ?? command.description ?? command.title ?? command.permission}`,
      ),
    ]
    return {
      appKey: manifest.appKey,
      markdown: lines.join('\n'),
      skills: manifest.skills ?? [],
    }
  }
}
