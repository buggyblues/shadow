import { apiError } from '../../../lib/api-error'
import { createHash } from 'node:crypto'
import {
  getBotPresenceExpiresAt,
  normalizeBotRuntimePresenceStatus,
  type PresenceChangePayload,
  type UserStatus,
} from '@shadowob/shared'
import type { Logger } from 'pino'
import type { Server as SocketIOServer } from 'socket.io'
import type { AgentDao } from '../data/agent.dao'
import type { ChannelMemberDao } from '../../messaging/data/channel-member.dao'
import type { UserDao } from '../../identity/data/user.dao'
import { signAgentToken, verifyToken } from '../../../lib/jwt'
import { reconcileBotMemberships } from '../../community/services/server.service'
import {
  getBotMode,
  applyBotAccessConfig,
  type BotMode,
  withoutAgentCredentials,
} from './bot-access'

const BOT_HEARTBEAT_ONLINE_MS = 90_000
const SLASH_COMMAND_NAME_RE = /^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/

type AgentRecord = Awaited<ReturnType<AgentDao['findById']>>
export type BotSlashCommand = {
  name: string
  description?: string
  aliases?: string[]
  packId?: string
  sourcePath?: string
  interaction?: Record<string, unknown>
}

export function effectiveAgentStatus(agent: AgentRecord): 'running' | 'stopped' | 'error' {
  if (!agent) return 'stopped'
  if (agent.status !== 'running') return agent.status
  if (!agent.lastHeartbeat) return 'stopped'
  return Date.now() - new Date(agent.lastHeartbeat).getTime() <= BOT_HEARTBEAT_ONLINE_MS
    ? 'running'
    : 'stopped'
}

function normalizeSlashCommandName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const name = value.trim().replace(/^\/+/, '')
  return SLASH_COMMAND_NAME_RE.test(name) ? name : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function readString(value: unknown, max = 2000): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined
}

function normalizeInteractionItems(value: unknown, max: number) {
  if (!Array.isArray(value)) return undefined
  const items = value
    .filter(isRecord)
    .map((item, index) => {
      const label =
        readString(item.label, 120) ?? readString(item.value, 120) ?? `Option ${index + 1}`
      const id = readString(item.id, 80) ?? readString(item.value, 80) ?? label
      const out: Record<string, unknown> = { id, label }
      const rawValue = readString(item.value, 2048)
      if (rawValue) out.value = rawValue
      const style = readString(item.style, 40)
      if (style && ['primary', 'secondary', 'destructive'].includes(style)) out.style = style
      return out
    })
    .filter((item) => item.id && item.label)
  return items.length > 0 ? items.slice(0, max) : undefined
}

function normalizeInteractionFields(value: unknown) {
  if (!Array.isArray(value)) return undefined
  const fields = value
    .filter(isRecord)
    .map((field, index) => {
      const id = readString(field.id, 80) ?? readString(field.name, 80) ?? `field_${index + 1}`
      const label = readString(field.label, 120) ?? readString(field.name, 120) ?? id
      const kind = readString(field.kind, 20) ?? readString(field.type, 20) ?? 'text'
      if (!['text', 'textarea', 'number', 'checkbox', 'select'].includes(kind)) return null
      const out: Record<string, unknown> = { id, kind, label }
      const placeholder = readString(field.placeholder, 200)
      const defaultValue = readString(field.defaultValue, 2048)
      if (placeholder) out.placeholder = placeholder
      if (defaultValue) out.defaultValue = defaultValue
      if (typeof field.required === 'boolean') out.required = field.required
      if (typeof field.maxLength === 'number') out.maxLength = field.maxLength
      if (typeof field.min === 'number') out.min = field.min
      if (typeof field.max === 'number') out.max = field.max
      const options = normalizeInteractionItems(field.options, 20)
      if (options) out.options = options
      return out
    })
    .filter((field): field is Record<string, unknown> => Boolean(field))
  return fields.length > 0 ? fields.slice(0, 12) : undefined
}

function normalizeSlashCommandInteraction(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined
  const kind = readString(value.kind, 20)
  if (!kind || !['buttons', 'select', 'form', 'approval'].includes(kind)) return undefined

  const out: Record<string, unknown> = { kind }
  const id = readString(value.id, 120)
  const prompt = readString(value.prompt)
  const submitLabel = readString(value.submitLabel, 40)
  const responsePrompt = readString(value.responsePrompt)
  const approvalCommentLabel = readString(value.approvalCommentLabel, 120)
  const buttons = normalizeInteractionItems(value.buttons, 8)
  const options = normalizeInteractionItems(value.options, 20)
  const fields = normalizeInteractionFields(value.fields)

  if (id) out.id = id
  if (prompt) out.prompt = prompt
  if (submitLabel) out.submitLabel = submitLabel
  if (responsePrompt) out.responsePrompt = responsePrompt
  if (approvalCommentLabel) out.approvalCommentLabel = approvalCommentLabel
  if (buttons) out.buttons = buttons
  if (options) out.options = options
  if (fields) out.fields = fields
  if (typeof value.oneShot === 'boolean') out.oneShot = value.oneShot
  return out
}

export function normalizeSlashCommands(input: unknown): BotSlashCommand[] {
  if (!Array.isArray(input)) return []
  const seen = new Set<string>()
  const commands: BotSlashCommand[] = []

  for (const raw of input) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const record = raw as Record<string, unknown>
    const name = normalizeSlashCommandName(record.name)
    if (!name) continue

    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)

    const aliases = Array.isArray(record.aliases)
      ? [
          ...new Set(
            record.aliases
              .map(normalizeSlashCommandName)
              .filter((alias): alias is string => Boolean(alias)),
          ),
        ].filter((alias) => alias.toLowerCase() !== key)
      : undefined
    const interaction = normalizeSlashCommandInteraction(record.interaction)

    commands.push({
      name,
      ...(typeof record.description === 'string' && record.description.trim()
        ? { description: record.description.trim().slice(0, 240) }
        : {}),
      ...(aliases && aliases.length > 0 ? { aliases } : {}),
      ...(typeof record.packId === 'string' && record.packId.trim()
        ? { packId: record.packId.trim().slice(0, 80) }
        : {}),
      ...(typeof record.sourcePath === 'string' && record.sourcePath.trim()
        ? { sourcePath: record.sourcePath.trim().slice(0, 500) }
        : {}),
      ...(interaction ? { interaction } : {}),
    })
  }

  return commands.slice(0, 200)
}

type AgentPerson = NonNullable<Awaited<ReturnType<UserDao['findById']>>>
function profile(user: AgentPerson) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    avatarUrl: user.avatarUrl,
    status: user.status,
    isBot: user.isBot,
  }
}

export class BotService {
  constructor(
    private deps: {
      agentDao: AgentDao
      userDao: UserDao
      logger: Logger
      channelMemberDao?: Pick<ChannelMemberDao, 'getAllChannelIds'>
      io?: Pick<SocketIOServer, 'to'>
    },
  ) {}

  private toPresenceUserStatus(status: string): UserStatus {
    if (status === 'online' || status === 'idle' || status === 'dnd') return status
    return 'offline'
  }

  private async broadcastAgentPresence(
    agent: NonNullable<AgentRecord>,
    options?: {
      botStatus?: string | null
      lastHeartbeat?: Date | string | null
      channelIds?: string[]
    },
  ) {
    if (!this.deps.io || !this.deps.channelMemberDao) return
    try {
      const botStatus = options?.botStatus ?? agent.status
      const heartbeat =
        options && 'lastHeartbeat' in options ? options.lastHeartbeat : agent.lastHeartbeat
      const heartbeatDate = heartbeat ? new Date(heartbeat) : null
      const lastHeartbeat =
        heartbeatDate && Number.isFinite(heartbeatDate.getTime())
          ? heartbeatDate.toISOString()
          : null
      const resolvedStatus = normalizeBotRuntimePresenceStatus({ botStatus, lastHeartbeat })
      const payload: PresenceChangePayload = {
        userId: agent.userId,
        status: this.toPresenceUserStatus(resolvedStatus),
        botId: agent.id,
        botStatus,
        lastHeartbeat,
        observedAt: new Date().toISOString(),
        expiresAt: getBotPresenceExpiresAt(lastHeartbeat),
      }
      const channelIds =
        options?.channelIds ?? (await this.deps.channelMemberDao.getAllChannelIds(agent.userId))
      for (const channelId of channelIds) {
        this.deps.io.to(`channel:${channelId}`).emit('presence:change', payload)
      }
    } catch (err) {
      this.deps.logger.warn(
        { err, botId: agent.id, userId: agent.userId },
        'Failed to broadcast agent presence',
      )
    }
  }

  async create(data: {
    name: string
    username: string
    description?: string
    avatarUrl?: string
    kernelType: string
    config: Record<string, unknown>
    botMode?: BotMode
    allowedServerIds?: string[]
    ownerId: string
    initialStatus?: 'running' | 'stopped'
    oauthAppId?: string
  }) {
    return this.deps.agentDao.provision(async (tx) => {
      let botUser: Awaited<ReturnType<typeof this.deps.agentDao.createBotUser>>
      try {
        botUser = await this.deps.agentDao.createBotUser(
          {
            username: data.username,
            displayName: data.name,
            avatarUrl: data.avatarUrl,
          },
          tx,
        )
      } catch (err) {
        const pgCode =
          (err as { code?: string })?.code ?? (err as { cause?: { code?: string } })?.cause?.code
        if (
          pgCode === '23505' ||
          (err instanceof Error && /unique.*constraint|duplicate key/i.test(err.message))
        ) {
          throw Object.assign(new Error('Username already taken'), { status: 409 })
        }
        throw err
      }

      if (!botUser) {
        throw Object.assign(new Error('Username already taken'), { status: 409 })
      }

      const agent = await this.deps.agentDao.create(
        {
          userId: botUser.id,
          kernelType: data.kernelType,
          config: applyBotAccessConfig(
            {
              ...withoutAgentCredentials(data.config),
              ...(data.description ? { description: data.description } : {}),
            },
            {
              botMode: data.botMode,
              allowedServerIds: data.allowedServerIds,
            },
          ),
          ownerId: data.ownerId,
          status: data.initialStatus ?? 'running',
          oauthAppId: data.oauthAppId,
        },
        tx,
      )
      if (!agent) throw Error('Bot creation failed')
      return {
        ...agent,
        enabled: agent.status !== 'stopped',
        status: effectiveAgentStatus(agent),
        botUser: profile(botUser),
      }
    })
  }

  private async withProfiles(rows: NonNullable<AgentRecord>[]) {
    if (!rows.length) return []
    const profiles = await this.deps.userDao.contactProfiles(
      rows.flatMap(({ userId, ownerId }) => [userId, ownerId]),
    )
    const people = new Map(profiles.map((person) => [person.id, person]))
    return rows.map((agent) => ({
      ...agent,
      enabled: agent.status !== 'stopped',
      status: effectiveAgentStatus(agent),
      botUser: people.get(agent.userId) ?? null,
      owner: people.get(agent.ownerId) ?? null,
    }))
  }

  async getById(id: string) {
    const row = await this.deps.agentDao.findById(id)
    return row ? (await this.withProfiles([row]))[0]! : null
  }

  async getByIds(ids: string[]) {
    const unique = [...new Set(ids)]
    if (!unique.length) return []
    const rows = await this.deps.agentDao.findByIds(unique)
    const byId = new Map(rows.map((row) => [row.id, row]))
    return this.withProfiles(unique.flatMap((id) => byId.get(id) ?? []))
  }

  async visibleOnProfile(ownerId: string, viewerId: string) {
    const rows = await this.deps.agentDao.findByOwnerId(ownerId)
    return this.withProfiles(
      rows.filter(
        (row) =>
          row.ownerId === ownerId &&
          (ownerId === viewerId || getBotMode(row.config) === 'shareable'),
      ),
    )
  }

  async listWithProfiles(ownerId: string, leased: NonNullable<AgentRecord>[] = []) {
    const owned = await this.deps.agentDao.findByOwnerId(ownerId)
    const rows = new Map(owned.filter((row) => row.ownerId === ownerId).map((row) => [row.id, row]))
    for (const row of leased)
      if (row.ownerId !== ownerId && !rows.has(row.id)) rows.set(row.id, row)
    return this.withProfiles([...rows.values()])
  }

  async update(
    id: string,
    ownerId: string,
    data: {
      enabled?: boolean
      name?: string
      description?: string
      avatarUrl?: string | null
      botMode?: BotMode
      allowedServerIds?: string[]
    },
  ) {
    const transition = await this.deps.agentDao.edit(id, async (tx, agent) => {
      if (agent.ownerId !== ownerId) {
        throw Object.assign(new Error('Not the owner of this Bot'), { status: 403 })
      }

      if (data.botMode === 'private') await this.deps.agentDao.assertNotRented(id, tx)
      const updates: { displayName?: string; avatarUrl?: string | null } = {}
      if (data.name !== undefined) updates.displayName = data.name
      if (data.avatarUrl !== undefined) updates.avatarUrl = data.avatarUrl

      if (Object.keys(updates).length > 0) {
        await this.deps.userDao.update(agent.userId, updates, tx)
      }

      if (
        data.description !== undefined ||
        data.botMode !== undefined ||
        data.allowedServerIds !== undefined
      ) {
        let config = { ...((agent.config as Record<string, unknown>) ?? {}) }
        if (data.description !== undefined) config.description = data.description
        config = applyBotAccessConfig(config, {
          botMode: data.botMode,
          allowedServerIds: data.allowedServerIds,
        })
        if (data.botMode !== undefined || data.allowedServerIds !== undefined)
          await reconcileBotMemberships(tx, agent.userId, config)
        await this.deps.agentDao.updateConfig(id, config, tx)
      }
      if (data.enabled === undefined) return null
      const target = data.enabled ? 'running' : 'stopped'
      if (agent.status === target) return null
      if (!data.enabled) await this.deps.userDao.updateStatus(agent.userId, 'offline', tx)
      return this.deps.agentDao.updateStatus(id, target, tx)
    })
    if (transition) {
      if (transition.status === 'stopped')
        this.deps.io?.to('user:' + transition.userId).disconnectSockets?.(true)
      await this.broadcastAgentPresence(transition)
    }
    return this.getById(id)
  }

  async getAll() {
    return this.deps.agentDao.findAll()
  }

  async getSlashCommands(botId: string, requesterUserId: string) {
    const agent = await this.deps.agentDao.findById(botId)
    if (!agent) {
      throw Object.assign(new Error('Bot not found'), { status: 404 })
    }
    if (agent.ownerId !== requesterUserId && agent.userId !== requesterUserId) {
      throw Object.assign(new Error('Forbidden'), { status: 403 })
    }
    return normalizeSlashCommands((agent.config as Record<string, unknown>)?.slashCommands)
  }

  async updateSlashCommands(
    botId: string,
    requesterUserId: string,
    commandsInput: unknown,
  ): Promise<BotSlashCommand[]> {
    const commands = normalizeSlashCommands(commandsInput)
    await this.deps.agentDao.edit(botId, async (tx, agent) => {
      if (agent.ownerId !== requesterUserId && agent.userId !== requesterUserId) {
        throw Object.assign(new Error('Forbidden'), { status: 403 })
      }

      await this.deps.agentDao.updateConfig(
        botId,
        {
          ...((agent.config as Record<string, unknown>) ?? {}),
          slashCommands: commands,
          slashCommandsUpdatedAt: new Date().toISOString(),
        },
        tx,
      )
    })
    return commands
  }

  credentialStatus(botId: string, ownerId: string) {
    return this.deps.agentDao.credentialStatus(botId, ownerId)
  }

  async revokeToken(botId: string, ownerId: string) {
    const userId = await this.deps.agentDao.edit(
      botId,
      async (tx, current) => {
        if (current.ownerId !== ownerId) throw apiError('BOT_NOT_FOUND', 404)
        await this.deps.agentDao.revokeCredential(tx, botId)
        return current.userId
      },
      ownerId,
    )
    this.deps.io?.to('user:' + userId).disconnectSockets?.(true)
  }

  /** Generate a long-lived JWT token for the agent's bot user */
  async generateToken(botId: string, ownerId: string) {
    const agent = await this.deps.agentDao.findById(botId)
    if (!agent) {
      throw Object.assign(new Error('Bot not found'), { status: 404 })
    }
    if (agent.ownerId !== ownerId) {
      throw Object.assign(new Error('Not the owner of this Bot'), { status: 403 })
    }

    const botUser = await this.deps.userDao.findById(agent.userId)
    if (!botUser || botUser.isBot === false) {
      throw Object.assign(new Error('Bot user not found'), { status: 404 })
    }

    const token = signAgentToken({
      userId: botUser.id,
      email: botUser.email,
      username: botUser.username,
      agentId: agent.id,
      ownerId: agent.ownerId,
      scopes: ['rental:usage:write'],
    })
    const tokenHash = createHash('sha256').update(token).digest('hex')
    const expiresAt = new Date(verifyToken(token, 'agent').exp! * 1000)
    await this.deps.agentDao.edit(
      botId,
      async (tx, current) => {
        if (current.ownerId !== ownerId || current.userId !== agent.userId)
          throw Object.assign(new Error('Bot owner changed'), { status: 409 })
        await this.deps.agentDao.rotateCredential(tx, {
          agentId: botId,
          userId: current.userId,
          ownerId,
          digest: tokenHash,
          expiresAt,
        })
      },
      ownerId,
    )

    this.deps.io?.to('user:' + agent.userId).disconnectSockets?.(true)
    return { token, expiresAt, agent, botUser: profile(botUser) }
  }

  // Heartbeats and owner changes lock the same bot. A late heartbeat cannot
  // bring a disabled participant back online.
  async heartbeat(botId: string, botUserId: string) {
    const updated = await this.deps.agentDao.edit(botId, async (tx, bot) => {
      if (bot.userId !== botUserId)
        throw Object.assign(new Error('User does not match Bot'), { status: 403 })
      if (bot.status === 'stopped')
        throw Object.assign(new Error('Bot is stopped'), {
          status: 409,
          code: 'bot_stopped',
        })
      const row = await this.deps.agentDao.updateHeartbeat(botId, tx)
      if (row) await this.deps.userDao.updateStatus(botUserId, 'online', tx)
      return row
    })
    if (updated) await this.broadcastAgentPresence(updated)
    return updated
  }

  async delete(id: string, ownerId?: string) {
    const { removed, channelIds } = await this.deps.agentDao.edit(id, async (tx, current) => {
      if (ownerId && ownerId !== current.ownerId)
        throw Object.assign(new Error('Not the owner of this Bot'), { status: 403 })
      await this.deps.agentDao.assertNotRented(id, tx)
      const channelIds =
        (await this.deps.channelMemberDao?.getAllChannelIds(current.userId, tx)) ?? []
      await this.deps.agentDao.deleteByUserIdAndId(current.ownerId, id, tx)
      await this.deps.userDao.deleteBot(current.userId, tx)
      return { removed: current, channelIds }
    })
    this.deps.io?.to('user:' + removed.userId).disconnectSockets?.(true)
    if (removed.status === 'running')
      await this.broadcastAgentPresence(
        { ...removed, status: 'stopped' },
        { lastHeartbeat: null, channelIds },
      )
  }
}
