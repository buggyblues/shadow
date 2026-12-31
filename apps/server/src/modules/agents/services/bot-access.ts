import { type BotMode, DEFAULT_BOT_MODE, getBotMode } from '../public-profile'

export { type BotMode, BOT_MODES, DEFAULT_BOT_MODE, getBotMode } from '../public-profile'

function uniqueStrings(value: unknown, max = 100): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const id = item.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    if (seen.size >= max) break
  }
  return [...seen]
}

export function getBotAllowedServerIds(config: unknown): string[] {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return []
  const record = config as Record<string, unknown>
  return uniqueStrings(record.allowedServerIds)
}

export function canBotJoinServer(config: unknown, serverId: string): boolean {
  const mode = getBotMode(config)
  if (mode === 'shareable') return true
  return getBotAllowedServerIds(config).includes(serverId)
}

export function botAdmissionError(
  config: unknown,
  serverId: string,
  role: 'owner' | 'tenant' | null,
) {
  if (!role) return 'Not the Bot owner or active tenant'
  if (role === 'tenant' && getBotMode(config) !== 'shareable')
    return 'Private Bot cannot be added by tenants'
  if (!canBotJoinServer(config, serverId)) return 'Private Bot is not allowlisted for this server'
  return null
}

export function applyBotAccessConfig(
  config: Record<string, unknown> | null | undefined,
  input: {
    botMode?: BotMode
    allowedServerIds?: string[]
  },
) {
  const next: Record<string, unknown> = { ...(config ?? {}) }

  if (input.botMode !== undefined) {
    next.botMode = input.botMode
  } else if (!next.botMode) {
    next.botMode = DEFAULT_BOT_MODE
  }

  if (input.allowedServerIds !== undefined) {
    next.allowedServerIds = uniqueStrings(input.allowedServerIds)
  } else if (!Array.isArray(next.allowedServerIds)) {
    next.allowedServerIds = getBotAllowedServerIds(next)
  }

  return next
}

export function withoutAgentCredentials(config: Record<string, unknown>) {
  const {
    serverWhitelist: _legacyServers,
    buddyMode: _legacyMode,
    buddyTag: _legacyTag,
    botMode: _mode,
    allowedServerIds: _servers,
    credentialRevokedAt: _revoked,
    lastToken: _legacy,
    lastTokenHash: _hash,
    lastTokenIssuedAt: _issued,
    ...other
  } = config
  return other
}
