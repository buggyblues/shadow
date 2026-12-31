export const API_BASE = '/api/admin'

export async function apiFetch<T>(path: string, opts?: RequestInit): Promise<T> {
  const token = localStorage.getItem('admin_token') ?? ''
  const res = await fetch(`${API_BASE}${path}`, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...(opts?.headers ?? {}),
    },
  })
  if (res.status === 403) {
    localStorage.removeItem('admin_token')
    window.location.reload()
    throw new Error('Admin access denied')
  }
  if (!res.ok) throw new Error(await res.text())
  return res.json() as Promise<T>
}

// ── Shared Types ────────────────────────────────────────────────────────────

export interface PaginatedResponse<T> {
  items: T[]
  total: number
  limit: number
  offset: number
  nextOffset: number | null
}

export interface Stats {
  totalUsers: number
  onlineUsers: number
  totalServers: number
  totalMessages: number
  totalChannels: number
  totalInviteCodes: number
  usedInviteCodes: number
  trends?: {
    periodDays: number
    points: Array<{
      date: string
      newUsers: number
      messages: number
      activeUsers: number
      usedInviteCodes: number
    }>
  }
}

export interface InviteCode {
  id: string
  code: string
  isActive: boolean
  usedBy: string | null
  usedAt: string | null
  note: string | null
  createdAt: string
  createdByUser: { id: string; username: string; displayName: string | null } | null
}

export interface User {
  id: string
  email: string
  username: string
  displayName: string | null
  avatarUrl: string | null
  status: string
  isBot: boolean
  createdAt: string
}

export interface Server {
  id: string
  name: string
  slug: string | null
  description: string | null
  iconUrl: string | null
  bannerUrl: string | null
  isPublic: boolean
  createdAt: string
}

export interface Channel {
  id: string
  name: string
  type: string
  serverId: string
}

export interface Message {
  id: string
  content: string
  channelId: string
  authorId: string
  createdAt: string
  author?: { username: string; displayName: string | null } | null
}

export interface MessageListResponse {
  messages: Message[]
  nextCursor: string | null
}

export interface AdminBot {
  id: string
  userId: string
  kernelType: string
  ownerId: string
  status: 'running' | 'stopped' | 'error'
  oauthAppId: string | null
  lastHeartbeat: string | null
  totalOnlineSeconds: number
  createdAt: string
  updatedAt: string
  botUser?: {
    id: string
    username: string
    displayName: string | null
    avatarUrl: string | null
    email: string
  } | null
  owner?: {
    id: string
    username: string
    displayName: string | null
  } | null
}

export interface PasswordChangeLog {
  id: string
  userId: string
  ipAddress: string | null
  userAgent: string | null
  success: boolean
  failureReason: string | null
  createdAt: string
  user?: {
    id: string
    email: string
    username: string
    displayName: string | null
  } | null
}

export interface SpaceAppInstallation {
  id: string
  serverId: string
  serverName: string
  serverSlug: string | null
  appKey: string
  name: string
  description: string | null
  iconUrl: string | null
  manifestUrl: string | null
  manifest?: Record<string, unknown> | null
  iframeEntry: string | null
  apiBaseUrl: string
  status: string
  commandCount: number
  skillCount: number
  grantCount: number
  inCatalog: boolean
  catalogEntryId: string | null
  catalogStatus: 'active' | 'disabled' | null
  categories: string[]
  supportedLanguages: string[]
  coverImageUrl: string | null
  createdAt: string
  updatedAt: string
}

export interface SpaceAppCatalogEntry {
  id: string
  appKey: string
  name: string
  description: string | null
  iconUrl: string | null
  manifestUrl: string | null
  status: 'active' | 'disabled'
  tagline: string | null
  summary: string | null
  categories: string[]
  supportedLanguages: string[]
  coverImageUrl: string | null
  gallery: Array<{ url: string; type: 'image' | 'video'; alt: string | null }>
  links: Array<{ label: string; url: string; type: string }>
  publisher: { name: string | null; websiteUrl: string | null } | null
  commandCount: number
  skillCount: number
  serverCount: number
  createdAt: string
  updatedAt: string
}
