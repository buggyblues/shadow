export type UserStatus = 'online' | 'idle' | 'dnd' | 'offline'
export type BotPresenceStatus = UserStatus | 'busy'
export type PresenceStatus = BotPresenceStatus

export const USER_STATUSES = ['online', 'idle', 'dnd', 'offline'] as const
export const BOT_PRESENCE_STATUSES = ['online', 'busy', 'idle', 'dnd', 'offline'] as const
export const BOT_HEARTBEAT_ONLINE_THRESHOLD_MS = 90_000

export interface PresenceChangePayload {
  userId: string
  status: UserStatus
  botId?: string | null
  botStatus?: string | null
  lastHeartbeat?: string | null
  observedAt?: string | null
  expiresAt?: string | null
}

export interface PresenceSnapshotPayload {
  channelId: string
  members: PresenceChangePayload[]
}

export function normalizeUserStatus(status?: string | null): UserStatus {
  if (status === 'online' || status === 'idle' || status === 'dnd' || status === 'offline') {
    return status
  }
  return 'offline'
}

export function normalizeBotPresenceStatus(
  status?: string | null,
  options?: { busy?: boolean },
): BotPresenceStatus {
  if (options?.busy) {
    return 'busy'
  }

  if (status === 'busy') {
    return 'busy'
  }

  return normalizeUserStatus(status)
}

export function normalizePresenceStatus(
  status?: string | null,
  options?: { busy?: boolean },
): PresenceStatus {
  return normalizeBotPresenceStatus(status, options)
}

export function isBotHeartbeatActive(
  lastHeartbeat?: string | number | Date | null,
  options?: { nowMs?: number; thresholdMs?: number },
): boolean {
  if (!lastHeartbeat) return false
  const heartbeatMs =
    lastHeartbeat instanceof Date ? lastHeartbeat.getTime() : new Date(lastHeartbeat).getTime()
  if (!Number.isFinite(heartbeatMs)) return false
  const nowMs = options?.nowMs ?? Date.now()
  const thresholdMs = options?.thresholdMs ?? BOT_HEARTBEAT_ONLINE_THRESHOLD_MS
  return nowMs - heartbeatMs <= thresholdMs
}

export function normalizeBotRuntimePresenceStatus({
  userStatus,
  botStatus,
  lastHeartbeat,
  busy = false,
  nowMs,
}: {
  userStatus?: string | null
  botStatus?: string | null
  lastHeartbeat?: string | number | Date | null
  busy?: boolean
  nowMs?: number
}): BotPresenceStatus {
  if (busy || botStatus === 'busy') return 'busy'
  if (botStatus === 'running') {
    return isBotHeartbeatActive(lastHeartbeat, { nowMs }) ? 'online' : 'offline'
  }

  const normalizedAgentStatus = normalizeBotPresenceStatus(botStatus)
  if (normalizedAgentStatus !== 'offline') return normalizedAgentStatus

  return 'offline'
}

export function resolvePresenceStatus({
  userStatus,
  isBot,
  botStatus,
  lastHeartbeat,
  busy = false,
  nowMs,
}: {
  userStatus?: string | null
  isBot?: boolean | null
  botStatus?: string | null
  lastHeartbeat?: string | number | Date | null
  busy?: boolean
  nowMs?: number
}): PresenceStatus {
  if (busy) return 'busy'
  if (isBot || botStatus != null || lastHeartbeat != null) {
    return normalizeBotRuntimePresenceStatus({
      userStatus,
      botStatus,
      lastHeartbeat,
      nowMs,
    })
  }
  return normalizePresenceStatus(userStatus)
}

export function getBotPresenceExpiresAt(
  lastHeartbeat?: string | number | Date | null,
  options?: { thresholdMs?: number },
): string | null {
  if (!lastHeartbeat) return null
  const heartbeatMs =
    lastHeartbeat instanceof Date ? lastHeartbeat.getTime() : new Date(lastHeartbeat).getTime()
  if (!Number.isFinite(heartbeatMs)) return null
  return new Date(
    heartbeatMs + (options?.thresholdMs ?? BOT_HEARTBEAT_ONLINE_THRESHOLD_MS),
  ).toISOString()
}

export function applyPresenceChangeToRuntime(
  current: {
    userStatus?: string | null
    isBot?: boolean | null
    botStatus?: string | null
    lastHeartbeat?: string | null
  },
  update: PresenceChangePayload,
  options?: { observedAt?: string },
): {
  userStatus: UserStatus
  botStatus?: string | null
  lastHeartbeat?: string | null
} {
  const observedAt = update.observedAt ?? options?.observedAt ?? new Date().toISOString()
  const userStatus = normalizeUserStatus(update.status)
  const hasAgentPresence =
    current.isBot === true ||
    current.botStatus != null ||
    current.lastHeartbeat != null ||
    update.botId != null ||
    update.botStatus !== undefined ||
    update.lastHeartbeat !== undefined

  if (!hasAgentPresence) return { userStatus }

  const botStatus = update.botStatus !== undefined ? update.botStatus : (current.botStatus ?? null)
  let lastHeartbeat = current.lastHeartbeat ?? null

  if (update.lastHeartbeat !== undefined) {
    lastHeartbeat = update.lastHeartbeat
  } else if (
    userStatus === 'online' &&
    (update.botStatus === 'running' || current.botStatus === 'running')
  ) {
    lastHeartbeat = observedAt
  } else if (userStatus === 'offline') {
    lastHeartbeat = null
  }

  return { userStatus, botStatus, lastHeartbeat }
}

export interface User {
  id: string
  email: string
  username: string
  displayName: string
  avatarUrl: string | null
  status: UserStatus
  isBot: boolean
  membership?: UserMembership
  createdAt: string
  updatedAt: string
}

export interface UserProfile {
  id: string
  username: string
  displayName: string
  avatarUrl: string | null
  status: UserStatus
  isBot: boolean
}

export interface LoginRequest {
  email: string
  password: string
}

export interface RegisterRequest {
  email: string
  username?: string
  displayName?: string
  password: string
  inviteCode?: string
}

export interface AuthResponse {
  user: User
  accessToken: string
  refreshToken: string
}

export interface UserMembershipTier {
  id: string
  level: number
  label: string
  capabilities: string[]
}

export interface UserMembership {
  status: string
  tier: UserMembershipTier
  level: number
  isMember: boolean
  memberSince?: string | null
  inviteCodeId?: string | null
  capabilities: string[]
}
