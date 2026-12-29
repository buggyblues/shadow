import { absoluteOAuthUrl } from './oauth-grant.service'
import { randomBytes } from 'node:crypto'
import { hash } from 'bcryptjs'
import type { OAuthAppDao } from '../data/oauth.dao'
import { type ActorInput, actorUserId, type OAuthActor } from '../../../security/actor'
import type {
  CreateOAuthAppInput,
  OAuthBotSendMessageInput,
  OAuthSendMessageInput,
  UpdateOAuthAppInput,
} from '../validation/oauth.schema'
import type { BotService } from '../../agents/services/bot.service'
import type { ChannelService } from '../../messaging/services/channel.service'
import type { MediaService } from '../../storage/services/media.service'
import type { MessageService } from '../../messaging/message-service'
import type { PolicyService } from '../../identity/services/policy.service'
import type { ServerService } from '../../community/services/server.service'
import type { WorkspaceService } from '../../storage/services/workspace.service'

function generateClientId(): string {
  return `shadow_${randomBytes(16).toString('hex')}`
}

function generateClientSecret(): string {
  return `shsec_${randomBytes(32).toString('hex')}`
}

function requireOAuthActor(actor: ActorInput): OAuthActor {
  if (typeof actor !== 'string' && actor.kind === 'oauth') return actor
  throw Object.assign(new Error('OAuth actor is required'), { status: 401 })
}

type OAuthAppRecord = NonNullable<Awaited<ReturnType<OAuthAppDao['findById']>>>
type OAuthMessageMetadataInput = OAuthSendMessageInput['metadata']
type OAuthLinkCardInput = NonNullable<NonNullable<OAuthMessageMetadataInput>['cards']>[number]

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase()
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1'
}

function parseCardUrl(value: string, label: string): URL {
  try {
    return new URL(value)
  } catch {
    throw Object.assign(new Error(`Invalid OAuth card ${label}`), { status: 400 })
  }
}

function isAllowedCardProtocol(url: URL): boolean {
  if (url.protocol === 'https:') return true
  return url.protocol === 'http:' && isLoopbackHost(url.hostname)
}

function collectOAuthCardOrigins(app: OAuthAppRecord): Set<string> {
  const origins = new Set<string>()
  const candidates = [app.homepageUrl, ...(app.redirectUris ?? [])].filter(
    (value): value is string => typeof value === 'string' && value.trim().length > 0,
  )
  for (const candidate of candidates) {
    try {
      const url = new URL(candidate)
      if (isAllowedCardProtocol(url)) origins.add(url.origin)
    } catch {
      // App registration validates these, but legacy data may not be clean.
    }
  }
  return origins
}

function assertCardUrlAllowed(url: URL, allowedOrigins: Set<string>, label: string) {
  if (!isAllowedCardProtocol(url)) {
    throw Object.assign(new Error(`OAuth card ${label} must use HTTPS`), { status: 400 })
  }
  if (!allowedOrigins.has(url.origin)) {
    throw Object.assign(new Error(`OAuth card ${label} origin is not registered`), {
      status: 403,
    })
  }
}

function maybeAllowedIconUrl(
  value: string | null | undefined,
  allowedOrigins: Set<string>,
): string | null {
  if (!value) return null
  try {
    const url = new URL(value)
    assertCardUrlAllowed(url, allowedOrigins, 'iconUrl')
    return url.toString()
  } catch {
    return null
  }
}

function firstNonEmpty(...values: Array<string | null | undefined>): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return null
}

export class OAuthService {
  constructor(
    private deps: {
      oauthAppDao: OAuthAppDao
      serverService: ServerService
      channelService: ChannelService
      messageService: MessageService
      workspaceService: WorkspaceService
      botService: BotService
      policyService: PolicyService
      mediaService: MediaService
    },
  ) {}

  // ─── App Management ───────────────────────────────

  async createApp(userId: string, input: CreateOAuthAppInput) {
    const { oauthAppDao } = this.deps
    const clientId = generateClientId()
    const clientSecret = generateClientSecret()
    const clientSecretHash = await hash(clientSecret, 10)

    const app = await oauthAppDao.create({
      userId,
      clientId,
      clientSecretHash,
      name: input.name,
      description: input.description,
      homepageUrl: input.homepageUrl,
      logoUrl: input.logoUrl,
      redirectUris: input.redirectUris,
      publicClient: input.publicClient,
    })

    return {
      id: app!.id,
      clientId,
      clientSecret: input.publicClient ? undefined : clientSecret,
      publicClient: app!.publicClient,
      name: app!.name,
      description: app!.description,
      redirectUris: app!.redirectUris,
      homepageUrl: app!.homepageUrl,
      logoUrl: app!.logoUrl,
      createdAt: app!.createdAt,
    }
  }

  async listApps(userId: string) {
    const { oauthAppDao } = this.deps
    const apps = await oauthAppDao.findByUserId(userId)
    return apps.map((a) => ({
      id: a.id,
      clientId: a.clientId,
      name: a.name,
      description: a.description,
      redirectUris: a.redirectUris,
      homepageUrl: a.homepageUrl,
      logoUrl: a.logoUrl,
      publicClient: a.publicClient,
      isActive: a.isActive,
      createdAt: a.createdAt,
    }))
  }

  async updateApp(userId: string, appId: string, input: UpdateOAuthAppInput) {
    const { oauthAppDao } = this.deps
    const app = await oauthAppDao.findById(appId)
    if (!app || app.userId !== userId) {
      throw Object.assign(new Error('App not found'), { status: 404 })
    }
    const updated = await oauthAppDao.update(appId, input)
    return {
      id: updated!.id,
      clientId: updated!.clientId,
      name: updated!.name,
      description: updated!.description,
      redirectUris: updated!.redirectUris,
      homepageUrl: updated!.homepageUrl,
      logoUrl: updated!.logoUrl,
      publicClient: updated!.publicClient,
      isActive: updated!.isActive,
      createdAt: updated!.createdAt,
    }
  }

  async deleteApp(userId: string, appId: string) {
    const { oauthAppDao } = this.deps
    const app = await oauthAppDao.findById(appId)
    if (!app || app.userId !== userId) {
      throw Object.assign(new Error('App not found'), { status: 404 })
    }
    await oauthAppDao.delete(appId)
  }

  async resetSecret(userId: string, appId: string) {
    const { oauthAppDao } = this.deps
    const app = await oauthAppDao.findById(appId)
    if (!app || app.userId !== userId) {
      throw Object.assign(new Error('App not found'), { status: 404 })
    }
    if (app.publicClient) {
      throw Object.assign(new Error('Public clients do not use client secrets'), { status: 400 })
    }
    const clientSecret = generateClientSecret()
    const clientSecretHash = await hash(clientSecret, 10)
    await oauthAppDao.updateSecret(appId, clientSecretHash)
    return { clientSecret }
  }

  // ─── OAuth API: Servers ───────────────────────────

  async getServers(actor: ActorInput) {
    const { mediaService, serverService } = this.deps
    const userId = actorUserId(actor)
    const servers = await serverService.getUserServers(userId)
    return servers.map((s) => ({
      id: s.server.id,
      name: s.server.name,
      slug: s.server.slug,
      iconUrl: absoluteOAuthUrl(mediaService.resolveAvatarUrl(s.server.iconUrl)),
      isPublic: s.server.isPublic,
    }))
  }

  async createServer(actor: ActorInput, input: { name: string; description?: string }) {
    const { serverService } = this.deps
    const userId = actorUserId(actor)
    const server = await serverService.create(
      { name: input.name, description: input.description },
      userId,
    )
    if (!server) {
      throw Object.assign(new Error('Failed to create server'), { status: 500 })
    }
    return {
      id: server.id,
      name: server.name,
      slug: server.slug,
      iconUrl: absoluteOAuthUrl(this.deps.mediaService.resolveAvatarUrl(server.iconUrl)),
      isPublic: server.isPublic,
    }
  }

  async inviteToServer(actor: ActorInput, serverId: string, targetUserId: string) {
    const { policyService, serverService } = this.deps
    // Get server to verify it exists and get the invite code
    const server = await serverService.getById(serverId)
    if (!server) {
      throw Object.assign(new Error('Server not found'), { status: 404 })
    }
    await policyService.requireServerRole(actor, serverId, 'admin')
    // Add user as a member
    await serverService.join(server.inviteCode, targetUserId, server.id)
    return { ok: true }
  }

  // ─── OAuth API: Channels ──────────────────────────

  async getChannels(actor: ActorInput, serverId: string) {
    const { channelService, policyService } = this.deps
    await policyService.requireServerMember(actor, serverId)
    const allowedIds = new Set(await policyService.accessibleChannelIds(actor, serverId))
    const channels = await channelService.getByServerId(serverId)
    return channels
      .filter((ch) => allowedIds.has(ch.id))
      .map((ch) => ({
        id: ch.id,
        name: ch.name,
        type: ch.type,
        topic: ch.topic,
      }))
  }

  async createChannel(actor: ActorInput, input: { serverId: string; name: string; type?: string }) {
    const { channelService } = this.deps
    const channel = await channelService.create(
      input.serverId,
      {
        name: input.name,
        type: (input.type as 'text' | 'voice' | 'announcement') ?? 'text',
      },
      actor,
    )
    if (!channel) {
      throw Object.assign(new Error('Failed to create channel'), { status: 500 })
    }
    return {
      id: channel.id,
      name: channel.name,
      type: channel.type,
      topic: channel.topic,
    }
  }

  // ─── OAuth API: Messages ──────────────────────────

  private normalizeOAuthLinkCard(
    actor: OAuthActor,
    app: OAuthAppRecord,
    allowedOrigins: Set<string>,
    card: OAuthLinkCardInput,
  ) {
    if (card.appId !== actor.appId) {
      throw Object.assign(new Error('OAuth card appId does not match token app'), {
        status: 403,
      })
    }

    if (allowedOrigins.size === 0) {
      throw Object.assign(new Error('OAuth app has no registered card origins'), {
        status: 400,
      })
    }

    const url = parseCardUrl(card.url, 'url')
    const embedUrl = parseCardUrl(card.embedUrl ?? card.url, 'embedUrl')
    const fallbackUrl = parseCardUrl(card.fallbackUrl ?? card.url, 'fallbackUrl')

    assertCardUrlAllowed(url, allowedOrigins, 'url')
    assertCardUrlAllowed(embedUrl, allowedOrigins, 'embedUrl')
    assertCardUrlAllowed(fallbackUrl, allowedOrigins, 'fallbackUrl')

    const requestedMeta = card.meta ?? {}
    const metaAvatarUrl = maybeAllowedIconUrl(requestedMeta.avatarUrl, allowedOrigins)
    const metaIconUrl = maybeAllowedIconUrl(requestedMeta.iconUrl, allowedOrigins)
    const metaCoverUrl = maybeAllowedIconUrl(requestedMeta.coverUrl, allowedOrigins)
    const cardIconUrl = maybeAllowedIconUrl(card.iconUrl, allowedOrigins)
    const appLogoUrl = maybeAllowedIconUrl(app.logoUrl, allowedOrigins)
    const iconUrl = metaAvatarUrl ?? metaIconUrl ?? cardIconUrl ?? appLogoUrl
    const homepageUrl =
      maybeAllowedIconUrl(app.homepageUrl, allowedOrigins) ??
      maybeAllowedIconUrl(requestedMeta.homepageUrl, allowedOrigins)

    return {
      id: card.id ?? `oauth-link-${randomBytes(8).toString('hex')}`,
      kind: 'oauth_link' as const,
      appId: actor.appId,
      clientId: app.clientId,
      title: card.title,
      description: card.description ?? app.description ?? null,
      iconUrl,
      meta: {
        appName: firstNonEmpty(requestedMeta.appName, app.name),
        avatarUrl: metaAvatarUrl ?? iconUrl,
        iconUrl,
        coverUrl: metaCoverUrl,
        homepageUrl,
        origin: url.origin,
      },
      url: url.toString(),
      embedUrl: embedUrl.toString(),
      fallbackUrl: fallbackUrl.toString(),
      scopes: card.scopes ?? [],
      action: {
        mode: card.action?.mode ?? 'open_iframe',
      },
    }
  }

  private async normalizeOAuthMessageMetadata(
    actor: ActorInput,
    metadata?: OAuthMessageMetadataInput,
  ) {
    const cards = metadata?.cards
    if (!cards || cards.length === 0) return metadata

    const oauthActor = requireOAuthActor(actor)
    const app = await this.deps.oauthAppDao.findById(oauthActor.appId)
    if (!app || !app.isActive) {
      throw Object.assign(new Error('OAuth app not found'), { status: 404 })
    }
    const allowedOrigins = collectOAuthCardOrigins(app)

    const normalizedCards = cards.map((card) =>
      this.normalizeOAuthLinkCard(oauthActor, app, allowedOrigins, card),
    )
    return {
      ...metadata,
      cards: normalizedCards,
    }
  }

  async getMessages(actor: ActorInput, channelId: string, limit?: number, cursor?: string) {
    const { messageService, policyService } = this.deps
    await policyService.requireChannelRead(actor, channelId)
    const userId = actorUserId(actor)
    const result = await messageService.getByChannelId(channelId, limit, cursor, userId)
    return {
      messages: result.messages.map((m) => ({
        id: m.id,
        content: m.content,
        channelId: m.channelId,
        authorId: m.authorId,
        createdAt: m.createdAt,
        metadata: m.metadata ?? null,
      })),
      hasMore: result.hasMore,
    }
  }

  async sendMessage(actor: ActorInput, channelId: string, input: OAuthSendMessageInput) {
    const { messageService, policyService } = this.deps
    await policyService.requireChannelRead(actor, channelId)
    const authorId = actorUserId(actor)
    const metadata = await this.normalizeOAuthMessageMetadata(actor, input.metadata)
    const message = await messageService.send(channelId, authorId, {
      content: input.content,
      metadata,
    })
    return {
      id: message.id,
      content: message.content,
      channelId: message.channelId,
      authorId: message.authorId,
      createdAt: message.createdAt,
      metadata: message.metadata ?? null,
    }
  }

  // ─── OAuth API: Workspaces ────────────────────────

  async getWorkspace(actor: ActorInput, workspaceId: string) {
    const { policyService, workspaceService } = this.deps
    const workspace = await workspaceService.getById(workspaceId)
    if (!workspace) {
      throw Object.assign(new Error('Workspace not found'), { status: 404 })
    }
    await policyService.requireServerMember(actor, workspace.serverId)
    return {
      id: workspace.id,
      name: workspace.name,
      description: workspace.description,
      serverId: workspace.serverId,
    }
  }

  // ─── OAuth API: Bots ───────────────────────────

  async createBot(actor: ActorInput, input: { name: string; kernelType?: string }) {
    const { userId, appId } = requireOAuthActor(actor)
    const agent = await this.deps.botService.create({
      name: input.name,
      username: 'bot_' + randomBytes(10).toString('hex'),
      kernelType: input.kernelType ?? 'external',
      config: {},
      ownerId: userId,
      oauthAppId: appId,
    })
    return { id: agent.id, userId: agent.userId }
  }

  async sendBotMessage(actor: ActorInput, botId: string, input: OAuthBotSendMessageInput) {
    const { botService, messageService, policyService } = this.deps
    const oauthActor = requireOAuthActor(actor)
    const agent = await botService.getById(botId)
    if (!agent || agent.oauthAppId !== oauthActor.appId || agent.ownerId !== oauthActor.userId)
      throw Object.assign(new Error('Bot not found'), { status: 404 })
    if (!agent.enabled || !agent.botUser?.isBot || agent.userId !== agent.botUser.id)
      throw Object.assign(new Error('Bot user not found'), { status: 404 })
    await policyService.requireChannelRead(actor, input.channelId)
    const metadata = await this.normalizeOAuthMessageMetadata(actor, input.metadata)

    const message = await messageService.send(input.channelId, agent.userId, {
      content: input.content,
      metadata,
    })
    return {
      id: message.id,
      content: message.content,
      channelId: message.channelId,
      authorId: message.authorId,
      createdAt: message.createdAt,
      metadata: message.metadata ?? null,
    }
  }
}
