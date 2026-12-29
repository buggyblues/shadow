import {
  Input,
  Pagination,
  PaginationContent,
  PaginationEllipsis,
  PaginationItem,
  PaginationLink,
  PaginationNext,
  PaginationPrevious,
  Search,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@shadowob/ui'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Bar,
  BarChart,
  CartesianGrid,
  ComposedChart,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { showConfirm } from '../components/confirm-dialog'
import {
  type AdminBot,
  API_BASE,
  apiFetch,
  type Channel,
  type InviteCode,
  type Message,
  type MessageListResponse,
  type PaginatedResponse,
  type PasswordChangeLog,
  type Server,
  type Stats,
  type User,
} from '../lib/admin-api'
import { SpaceAppsTab } from '../tabs/SpaceAppsTab'
import { ConfigManagementPage } from './config-management'

/* ── Login ─────────────────────────────────────────── */
function LoginPanel({ onLogin }: { onLogin: (token: string) => void }) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [err, setErr] = useState('')

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault()
    setErr('')
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      })
      if (!res.ok) throw new Error('Login failed')
      const data = (await res.json()) as { accessToken: string }
      // Verify admin access
      const checkRes = await fetch(`${API_BASE}/stats`, {
        headers: { Authorization: `Bearer ${data.accessToken}` },
      })
      if (checkRes.status === 403) {
        throw new Error('此账号没有管理员权限')
      }
      if (!checkRes.ok) {
        throw new Error('Admin verification failed')
      }
      localStorage.setItem('admin_token', data.accessToken)
      onLogin(data.accessToken)
    } catch (e) {
      const msg = e instanceof Error ? e.message : '登录失败'
      setErr(msg === 'Login failed' ? '登录失败，请检查邮箱和密码' : msg)
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-zinc-950">
      <form
        onSubmit={handleLogin}
        className="bg-zinc-900 rounded-2xl p-8 w-full max-w-sm border border-zinc-800 space-y-4"
      >
        <h1 className="text-2xl font-bold text-white text-center">🛡️ Shadow Admin</h1>
        <p className="text-zinc-400 text-center text-sm">管理员登录</p>
        {err && <p className="text-red-400 text-sm bg-red-500/10 rounded-lg p-2">{err}</p>}
        <input
          type="email"
          placeholder="邮箱"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className="w-full bg-zinc-800 text-white rounded-lg px-4 py-3 outline-none focus:ring-2 focus:ring-indigo-500"
          required
        />
        <input
          type="password"
          placeholder="密码"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoComplete="off"
          data-1p-ignore
          data-lpignore="true"
          data-form-type="other"
          className="w-full bg-zinc-800 text-white rounded-lg px-4 py-3 outline-none focus:ring-2 focus:ring-indigo-500"
          required
        />
        <button
          type="submit"
          className="w-full bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg py-3 font-bold transition"
        >
          登录
        </button>
      </form>
    </div>
  )
}

/* ── Stats Card ─────────────────────────────────────── */
function StatCard({
  label,
  value,
  color,
}: {
  label: string
  value: number | string
  color: string
}) {
  return (
    <div className="bg-zinc-900 rounded-xl p-5 border border-zinc-800">
      <p className="text-zinc-400 text-sm mb-1">{label}</p>
      <p className={`text-3xl font-bold ${color}`}>{value}</p>
    </div>
  )
}

/* ── Tabs ────────────────────────────────────────────── */
type Tab =
  | 'stats'
  | 'invites'
  | 'users'
  | 'servers'
  | 'spaceApps'
  | 'bots'
  | 'passwordLogs'
  | 'config'

interface TrendPoint {
  date: string
  newUsers: number
  messages: number
  activeUsers: number
  usedInviteCodes: number
  cumulativeUsers: number
}

interface StatsSummary {
  trendWindowDays: number
  periodNewUsers: number
  periodMessages: number
  avgDAU: number
  dauRatePct: number
  msgPerActiveUser: number
  growthVsPreviousPct: number | null
  inviteUseRatePct: number
  dailyTrendData: TrendPoint[]
}

type UserStatusFilter = 'all' | 'online' | 'offline' | 'idle'
type UserTypeFilter = 'all' | 'user' | 'bot'
type UserSortBy = 'createdAt' | 'username' | 'email' | 'status'
type SortOrder = 'asc' | 'desc'
type BotStatusFilter = 'all' | 'running' | 'stopped' | 'error'
type BotSortBy = 'updatedAt' | 'name' | 'owner' | 'kernelType' | 'status'

const USER_STATUS_OPTIONS: { value: UserStatusFilter; label: string }[] = [
  { value: 'all', label: '全部状态' },
  { value: 'online', label: '在线' },
  { value: 'idle', label: '空闲' },
  { value: 'offline', label: '离线' },
]

const USER_SORT_OPTIONS: { value: UserSortBy; label: string }[] = [
  { value: 'createdAt', label: '注册时间' },
  { value: 'username', label: '用户名' },
  { value: 'email', label: '邮箱' },
  { value: 'status', label: '状态' },
]

const USER_SORT_ORDER_OPTIONS: { value: SortOrder; label: string }[] = [
  { value: 'desc', label: '降序' },
  { value: 'asc', label: '升序' },
]

const USER_PAGE_SIZE_OPTIONS = [10, 20, 50]
const AGENT_PAGE_SIZE_OPTIONS = [10, 20, 50]
const DEFAULT_ADMIN_PAGE_SIZE = 50
const STATS_WINDOW_OPTIONS = [7, 14, 21, 30]

const AGENT_STATUS_OPTIONS: { value: BotStatusFilter; label: string }[] = [
  { value: 'all', label: '全部状态' },
  { value: 'running', label: '在线' },
  { value: 'error', label: '异常' },
  { value: 'stopped', label: '离线' },
]

const AGENT_SORT_OPTIONS: { value: BotSortBy; label: string }[] = [
  { value: 'updatedAt', label: '更新时间' },
  { value: 'name', label: '名称' },
  { value: 'owner', label: '所有者' },
  { value: 'kernelType', label: '引擎' },
  { value: 'status', label: '状态' },
]

const AGENT_SORT_ORDER_OPTIONS: { value: SortOrder; label: string }[] = [
  { value: 'desc', label: '降序' },
  { value: 'asc', label: '升序' },
]

function getPaginationWindow(page: number, totalPages: number, maxWindow = 5): number[] {
  if (totalPages <= 1) return []

  let start = Math.max(1, page - Math.floor(maxWindow / 2))
  const end = Math.min(totalPages, start + maxWindow - 1)

  if (end - start + 1 < maxWindow) {
    start = Math.max(1, end - maxWindow + 1)
  }

  return Array.from({ length: end - start + 1 }, (_, i) => start + i)
}

function CompactPagination({
  page,
  total,
  totalPages,
  visibleStart,
  visibleEnd,
  onPageChange,
}: {
  page: number
  total: number
  totalPages: number
  visibleStart: number
  visibleEnd: number
  onPageChange: (page: number) => void
}) {
  if (total <= 0) return null
  const windowPages = getPaginationWindow(page, totalPages)
  const first = windowPages[0] ?? 1
  const last = windowPages[windowPages.length - 1] ?? totalPages

  return (
    <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
      <p className="text-xs text-zinc-500">
        共 {total} 条，显示 {visibleStart}-{visibleEnd} 条
      </p>
      {totalPages > 1 && (
        <Pagination>
          <PaginationContent>
            <PaginationItem>
              <PaginationPrevious
                href="#"
                className={page === 1 ? 'pointer-events-none opacity-50' : ''}
                onClick={(e) => {
                  e.preventDefault()
                  if (page > 1) onPageChange(page - 1)
                }}
              />
            </PaginationItem>
            {first > 1 && (
              <>
                <PaginationItem>
                  <PaginationLink
                    href="#"
                    isActive={page === 1}
                    onClick={(e) => {
                      e.preventDefault()
                      onPageChange(1)
                    }}
                  >
                    1
                  </PaginationLink>
                </PaginationItem>
                {first > 2 && (
                  <PaginationItem>
                    <PaginationEllipsis />
                  </PaginationItem>
                )}
              </>
            )}
            {windowPages.map((item) => (
              <PaginationItem key={item}>
                <PaginationLink
                  href="#"
                  isActive={page === item}
                  onClick={(e) => {
                    e.preventDefault()
                    onPageChange(item)
                  }}
                >
                  {item}
                </PaginationLink>
              </PaginationItem>
            ))}
            {last < totalPages - 1 && (
              <PaginationItem>
                <PaginationEllipsis />
              </PaginationItem>
            )}
            {last !== totalPages && (
              <PaginationItem>
                <PaginationLink
                  href="#"
                  isActive={page === totalPages}
                  onClick={(e) => {
                    e.preventDefault()
                    onPageChange(totalPages)
                  }}
                >
                  {totalPages}
                </PaginationLink>
              </PaginationItem>
            )}
            <PaginationItem>
              <PaginationNext
                href="#"
                className={page === totalPages ? 'pointer-events-none opacity-50' : ''}
                onClick={(e) => {
                  e.preventDefault()
                  if (page < totalPages) onPageChange(page + 1)
                }}
              />
            </PaginationItem>
          </PaginationContent>
        </Pagination>
      )}
    </div>
  )
}

function formatTooltipValue(value?: unknown) {
  if (value === undefined || value === null) return '0'

  const normalized =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN

  if (!Number.isFinite(normalized)) return String(value)
  return normalized.toLocaleString()
}

function formatPercent(value: number | null | undefined): string {
  if (!Number.isFinite(value ?? NaN)) return '—'
  return `${(value ?? 0).toFixed(1)}%`
}

function formatChartDate(value: string) {
  return value.split('-').slice(1).join('-')
}

function buildTrendSummary(stats: Stats | null): StatsSummary | null {
  if (
    !stats ||
    !stats.trends ||
    !Array.isArray(stats.trends.points) ||
    !stats.trends.points.length
  ) {
    return null
  }

  const points = stats.trends.points
  const ordered = [...points].sort((a, b) => a.date.localeCompare(b.date))
  const totalNewUsersInWindow = ordered.reduce((sum, item) => sum + item.newUsers, 0)
  const periodMessages = ordered.reduce((sum, item) => sum + item.messages, 0)
  const totalActiveByMessageWindow = ordered.reduce((sum, item) => sum + item.activeUsers, 0)
  const avgDAU = ordered.length ? totalActiveByMessageWindow / ordered.length : 0
  const dauRatePct = stats.totalUsers > 0 ? (avgDAU / stats.totalUsers) * 100 : 0

  const splitIndex = Math.floor(ordered.length / 2)
  const firstWindow = ordered.slice(0, splitIndex)
  const secondWindow = ordered.slice(splitIndex)
  const firstWindowUsers = firstWindow.reduce((sum, item) => sum + item.newUsers, 0)
  const secondWindowUsers = secondWindow.reduce((sum, item) => sum + item.newUsers, 0)
  const growthVsPreviousPct = (() => {
    if (firstWindowUsers === 0) return secondWindowUsers > 0 ? 100 : 0
    return ((secondWindowUsers - firstWindowUsers) / firstWindowUsers) * 100
  })()

  const msgPerActiveUser =
    totalActiveByMessageWindow > 0 ? periodMessages / totalActiveByMessageWindow : 0

  const inviteUseRatePct =
    stats.totalInviteCodes > 0 ? (stats.usedInviteCodes / stats.totalInviteCodes) * 100 : 0

  const baselineUsers = Math.max(stats.totalUsers - totalNewUsersInWindow, 0)
  let runningTotal = baselineUsers
  const dailyTrendData = ordered.map((item) => {
    runningTotal += item.newUsers
    return { ...item, cumulativeUsers: runningTotal }
  })

  return {
    trendWindowDays: ordered.length,
    periodNewUsers: totalNewUsersInWindow,
    periodMessages: periodMessages,
    avgDAU,
    dauRatePct,
    msgPerActiveUser,
    growthVsPreviousPct,
    inviteUseRatePct,
    dailyTrendData,
  }
}

/* ── Dashboard Content ──────────────────────────────── */
function DashboardContent() {
  const { t } = useTranslation()
  const userTypeOptions: { value: UserTypeFilter; label: string }[] = [
    { value: 'all', label: t('allTypes') },
    { value: 'user', label: t('user') },
    { value: 'bot', label: t('bot') },
  ]
  const [tab, setTab] = useState<Tab>('stats')
  const [stats, setStats] = useState<Stats | null>(null)
  const statsSummary = useMemo(() => buildTrendSummary(stats), [stats])
  const [statsLoading, setStatsLoading] = useState(false)
  const [statsWindowDays, setStatsWindowDays] = useState<number>(14)
  const [invites, setInvites] = useState<InviteCode[]>([])
  const [inviteTotalCount, setInviteTotalCount] = useState(0)
  const [invitePage, setInvitePage] = useState(1)
  const [users, setUsers] = useState<User[]>([])
  const [userTotalCount, setUserTotalCount] = useState(0)
  const [servers, setServers] = useState<Server[]>([])
  const [serverTotalCount, setServerTotalCount] = useState(0)
  const [serverPage, setServerPage] = useState(1)
  const [genCount, setGenCount] = useState(1)
  const [genNote, setGenNote] = useState('')
  const [loading, setLoading] = useState(false)
  const [selectedServer, setSelectedServer] = useState<Server | null>(null)
  const [serverChannels, setServerChannels] = useState<Channel[]>([])
  const [channelTotalCount, setChannelTotalCount] = useState(0)
  const [channelPage, setChannelPage] = useState(1)
  const [selectedChannel, setSelectedChannel] = useState<Channel | null>(null)
  const [channelMessages, setChannelMessages] = useState<Message[]>([])
  const [channelCursor, setChannelCursor] = useState<string | null>(null)
  const [editingServer, setEditingServer] = useState<Server | null>(null)
  const [editServerForm, setEditServerForm] = useState<{
    name: string
    slug: string
    description: string
    isPublic: boolean
  }>({ name: '', slug: '', description: '', isPublic: false })
  const [adminBots, setAdminBots] = useState<AdminBot[]>([])
  const [botSearch, setBotSearch] = useState('')
  const [botStatusFilter, setBotStatusFilter] = useState<BotStatusFilter>('all')
  const [botSortBy, setBotSortBy] = useState<BotSortBy>('updatedAt')
  const [botSortOrder, setBotSortOrder] = useState<SortOrder>('desc')
  const [botPage, setBotPage] = useState(1)
  const [botPageSize, setBotPageSize] = useState<number>(10)
  const [botTotalCount, setBotTotalCount] = useState(0)
  const [passwordLogs, setPasswordLogs] = useState<PasswordChangeLog[]>([])
  const [passwordLogTotalCount, setPasswordLogTotalCount] = useState(0)
  const [passwordLogPage, setPasswordLogPage] = useState(1)
  const [userSearch, setUserSearch] = useState('')
  const [userStatusFilter, setUserStatusFilter] = useState<UserStatusFilter>('all')
  const [userTypeFilter, setUserTypeFilter] = useState<UserTypeFilter>('all')
  const [userSortBy, setUserSortBy] = useState<UserSortBy>('createdAt')
  const [userSortOrder, setUserSortOrder] = useState<SortOrder>('desc')
  const [userPage, setUserPage] = useState(1)
  const [userPageSize, setUserPageSize] = useState<number>(10)

  const loadStats = async () => {
    setStatsLoading(true)
    try {
      setStats(await apiFetch<Stats>(`/stats?days=${statsWindowDays}`))
    } catch {
      /* */
    } finally {
      setStatsLoading(false)
    }
  }

  const loadInvites = async (page = invitePage) => {
    try {
      const params = new URLSearchParams({
        limit: String(DEFAULT_ADMIN_PAGE_SIZE),
        offset: String((page - 1) * DEFAULT_ADMIN_PAGE_SIZE),
      })
      const data = await apiFetch<PaginatedResponse<InviteCode>>(
        `/invite-codes?${params.toString()}`,
      )
      setInvites(data.items)
      setInviteTotalCount(data.total)
    } catch {
      /* */
    }
  }

  const loadUsers = async (page = userPage) => {
    try {
      const params = new URLSearchParams({
        limit: String(userPageSize),
        offset: String((page - 1) * userPageSize),
        sortBy: userSortBy,
        sortOrder: userSortOrder,
      })
      const search = userSearch.trim()
      if (search) params.set('search', search)
      if (userStatusFilter !== 'all') params.set('status', userStatusFilter)
      if (userTypeFilter !== 'all') params.set('type', userTypeFilter)

      const data = await apiFetch<PaginatedResponse<User>>(`/users?${params.toString()}`)
      setUsers(data.items)
      setUserTotalCount(data.total)
    } catch {
      /* */
    }
  }

  const userTotal = userTotalCount
  const userTotalPages = Math.max(1, Math.ceil(userTotal / userPageSize))
  const userList = users

  const userPaginationWindow = useMemo(() => {
    return getPaginationWindow(userPage, userTotalPages)
  }, [userPage, userTotalPages])

  const userPaginationFirst = userPaginationWindow[0] ?? 1
  const userPaginationLast = userPaginationWindow[userPaginationWindow.length - 1] ?? userTotalPages

  const userVisibleStart = userTotal === 0 ? 0 : (userPage - 1) * userPageSize + 1
  const userVisibleEnd = Math.min(userPage * userPageSize, userTotal)

  useEffect(() => {
    setUserPage(1)
  }, [userSearch, userStatusFilter, userTypeFilter, userSortBy, userSortOrder, userPageSize])

  useEffect(() => {
    if (userPage > userTotalPages) {
      setUserPage(userTotalPages)
    } else if (userPage < 1) {
      setUserPage(1)
    }
  }, [userPage, userTotalPages])

  const inviteTotal = inviteTotalCount
  const inviteTotalPages = Math.max(1, Math.ceil(inviteTotal / DEFAULT_ADMIN_PAGE_SIZE))
  const inviteVisibleStart = inviteTotal === 0 ? 0 : (invitePage - 1) * DEFAULT_ADMIN_PAGE_SIZE + 1
  const inviteVisibleEnd = Math.min(invitePage * DEFAULT_ADMIN_PAGE_SIZE, inviteTotal)

  useEffect(() => {
    if (invitePage > inviteTotalPages) {
      setInvitePage(inviteTotalPages)
    } else if (invitePage < 1) {
      setInvitePage(1)
    }
  }, [invitePage, inviteTotalPages])

  const serverTotal = serverTotalCount
  const serverTotalPages = Math.max(1, Math.ceil(serverTotal / DEFAULT_ADMIN_PAGE_SIZE))
  const serverVisibleStart = serverTotal === 0 ? 0 : (serverPage - 1) * DEFAULT_ADMIN_PAGE_SIZE + 1
  const serverVisibleEnd = Math.min(serverPage * DEFAULT_ADMIN_PAGE_SIZE, serverTotal)

  useEffect(() => {
    if (serverPage > serverTotalPages) {
      setServerPage(serverTotalPages)
    } else if (serverPage < 1) {
      setServerPage(1)
    }
  }, [serverPage, serverTotalPages])

  const channelTotal = channelTotalCount
  const channelTotalPages = Math.max(1, Math.ceil(channelTotal / DEFAULT_ADMIN_PAGE_SIZE))
  const channelVisibleStart =
    channelTotal === 0 ? 0 : (channelPage - 1) * DEFAULT_ADMIN_PAGE_SIZE + 1
  const channelVisibleEnd = Math.min(channelPage * DEFAULT_ADMIN_PAGE_SIZE, channelTotal)

  useEffect(() => {
    if (channelPage > channelTotalPages) {
      setChannelPage(channelTotalPages)
    } else if (channelPage < 1) {
      setChannelPage(1)
    }
  }, [channelPage, channelTotalPages])

  const botTotal = botTotalCount
  const botTotalPages = Math.max(1, Math.ceil(botTotal / botPageSize))
  const botList = adminBots

  const botPaginationWindow = useMemo(() => {
    return getPaginationWindow(botPage, botTotalPages)
  }, [botPage, botTotalPages])

  const botPaginationFirst = botPaginationWindow[0] ?? 1
  const botPaginationLast = botPaginationWindow[botPaginationWindow.length - 1] ?? botTotalPages

  const botVisibleStart = botTotal === 0 ? 0 : (botPage - 1) * botPageSize + 1
  const botVisibleEnd = Math.min(botPage * botPageSize, botTotal)

  useEffect(() => {
    setBotPage(1)
  }, [botSearch, botStatusFilter, botSortBy, botSortOrder, botPageSize])

  useEffect(() => {
    if (botPage > botTotalPages) {
      setBotPage(botTotalPages)
    } else if (botPage < 1) {
      setBotPage(1)
    }
  }, [botPage, botTotalPages])

  const passwordLogTotal = passwordLogTotalCount
  const passwordLogTotalPages = Math.max(1, Math.ceil(passwordLogTotal / DEFAULT_ADMIN_PAGE_SIZE))
  const passwordLogVisibleStart =
    passwordLogTotal === 0 ? 0 : (passwordLogPage - 1) * DEFAULT_ADMIN_PAGE_SIZE + 1
  const passwordLogVisibleEnd = Math.min(
    passwordLogPage * DEFAULT_ADMIN_PAGE_SIZE,
    passwordLogTotal,
  )

  useEffect(() => {
    if (passwordLogPage > passwordLogTotalPages) {
      setPasswordLogPage(passwordLogTotalPages)
    } else if (passwordLogPage < 1) {
      setPasswordLogPage(1)
    }
  }, [passwordLogPage, passwordLogTotalPages])

  const loadServers = async (page = serverPage) => {
    try {
      const params = new URLSearchParams({
        limit: String(DEFAULT_ADMIN_PAGE_SIZE),
        offset: String((page - 1) * DEFAULT_ADMIN_PAGE_SIZE),
      })
      const data = await apiFetch<PaginatedResponse<Server>>(`/servers?${params.toString()}`)
      setServers(data.items)
      setServerTotalCount(data.total)
    } catch {
      /* */
    }
  }

  const loadServerChannels = async (serverId: string, page = channelPage) => {
    try {
      const params = new URLSearchParams({
        limit: String(DEFAULT_ADMIN_PAGE_SIZE),
        offset: String((page - 1) * DEFAULT_ADMIN_PAGE_SIZE),
      })
      const data = await apiFetch<PaginatedResponse<Channel>>(
        `/servers/${serverId}/channels?${params.toString()}`,
      )
      setServerChannels(data.items)
      setChannelTotalCount(data.total)
    } catch {
      /* */
    }
  }

  const loadChannelMessages = async (serverId: string, channelId: string, cursor?: string) => {
    try {
      const params = new URLSearchParams({
        limit: String(DEFAULT_ADMIN_PAGE_SIZE),
      })
      if (cursor) params.set('cursor', cursor)
      const data = await apiFetch<MessageListResponse>(
        `/servers/${serverId}/channels/${channelId}/messages?${params.toString()}`,
      )
      setChannelMessages((prev) => (cursor ? [...data.messages, ...prev] : data.messages))
      setChannelCursor(data.nextCursor)
    } catch {
      /* */
    }
  }

  const loadBots = async (page = botPage) => {
    try {
      const params = new URLSearchParams({
        limit: String(botPageSize),
        offset: String((page - 1) * botPageSize),
        sortBy: botSortBy,
        sortOrder: botSortOrder,
      })
      const search = botSearch.trim()
      if (search) params.set('search', search)
      if (botStatusFilter !== 'all') params.set('status', botStatusFilter)

      const data = await apiFetch<PaginatedResponse<AdminBot>>(`/bots?${params.toString()}`)
      setAdminBots(data.items)
      setBotTotalCount(data.total)
    } catch {
      /* */
    }
  }

  const loadPasswordLogs = async (page = passwordLogPage) => {
    try {
      const params = new URLSearchParams({
        limit: String(DEFAULT_ADMIN_PAGE_SIZE),
        offset: String((page - 1) * DEFAULT_ADMIN_PAGE_SIZE),
      })
      const data = await apiFetch<PaginatedResponse<PasswordChangeLog>>(
        `/password-logs?${params.toString()}`,
      )
      setPasswordLogs(data.items)
      setPasswordLogTotalCount(data.total)
    } catch {
      /* */
    }
  }

  useEffect(() => {
    loadStats()
  }, [statsWindowDays])

  useEffect(() => {
    if (tab === 'invites') loadInvites(invitePage)
  }, [tab, invitePage])

  useEffect(() => {
    if (tab === 'users') loadUsers(userPage)
  }, [
    tab,
    userPage,
    userSearch,
    userStatusFilter,
    userTypeFilter,
    userSortBy,
    userSortOrder,
    userPageSize,
  ])

  useEffect(() => {
    if (tab === 'servers') loadServers(serverPage)
  }, [tab, serverPage])

  useEffect(() => {
    if (tab === 'servers' && selectedServer && !selectedChannel) {
      loadServerChannels(selectedServer.id, channelPage)
    }
  }, [tab, selectedServer?.id, selectedChannel?.id, channelPage])

  useEffect(() => {
    if (tab === 'bots') loadBots(botPage)
  }, [tab, botPage, botSearch, botStatusFilter, botSortBy, botSortOrder, botPageSize])

  useEffect(() => {
    if (tab === 'passwordLogs') loadPasswordLogs(passwordLogPage)
  }, [tab, passwordLogPage])

  const generateCodes = async () => {
    setLoading(true)
    try {
      await apiFetch('/invite-codes', {
        method: 'POST',
        body: JSON.stringify({ count: genCount, note: genNote || undefined }),
      })
      setGenNote('')
      loadInvites(invitePage)
      loadStats()
    } catch {
      /* */
    }
    setLoading(false)
  }

  const deleteInvite = async (id: string) => {
    await apiFetch(`/invite-codes/${id}`, { method: 'DELETE' })
    loadInvites(invitePage)
    loadStats()
  }

  const deleteServer = async (id: string) => {
    if (!confirm('确定要删除该服务器吗？')) return
    await apiFetch(`/servers/${id}`, { method: 'DELETE' })
    loadServers(serverPage)
    loadStats()
    if (selectedServer?.id === id) {
      setSelectedServer(null)
      setServerChannels([])
      setChannelTotalCount(0)
      setChannelPage(1)
      setSelectedChannel(null)
      setChannelMessages([])
      setChannelCursor(null)
    }
  }

  const deleteChannel = async (id: string) => {
    if (!confirm('确定要删除该频道吗？')) return
    await apiFetch(`/channels/${id}`, { method: 'DELETE' })
    if (selectedServer) loadServerChannels(selectedServer.id, channelPage)
    loadStats()
    if (selectedChannel?.id === id) {
      setSelectedChannel(null)
      setChannelMessages([])
      setChannelCursor(null)
    }
  }

  const deleteMessage = async (id: string) => {
    if (!confirm('确定要删除该消息吗？')) return
    await apiFetch(`/messages/${id}`, { method: 'DELETE' })
    if (selectedServer && selectedChannel) {
      loadChannelMessages(selectedServer.id, selectedChannel.id)
    }
  }

  const deleteBot = async (id: string) => {
    if (!(await showConfirm({ message: t('deleteBot'), confirmLabel: t('remove'), danger: true })))
      return
    await apiFetch(`/bots/${id}`, { method: 'DELETE' })
    loadBots(botPage)
  }

  const openEditServer = (s: Server) => {
    setEditingServer(s)
    setEditServerForm({
      name: s.name,
      slug: s.slug ?? '',
      description: s.description ?? '',
      isPublic: s.isPublic,
    })
  }

  const saveEditServer = async () => {
    if (!editingServer) return
    try {
      await apiFetch(`/servers/${editingServer.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          name: editServerForm.name,
          slug: editServerForm.slug || null,
          description: editServerForm.description || null,
          isPublic: editServerForm.isPublic,
        }),
      })
      setEditingServer(null)
      loadServers(serverPage)
    } catch {
      /* */
    }
  }

  const tabs: { key: Tab; label: string }[] = [
    { key: 'stats', label: '📊 数据看板' },
    { key: 'invites', label: '🎟️ 邀请码' },
    { key: 'users', label: '👤 用户管理' },
    { key: 'servers', label: '🖥️ 服务器管理' },
    { key: 'spaceApps', label: '🧩 Space App' },
    { key: 'bots', label: t('botManagement') },
    { key: 'passwordLogs', label: '🔐 密码日志' },
    { key: 'config', label: '🔧 Config Platform' },
  ]

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100">
      {/* Header */}
      <header className="bg-zinc-900 border-b border-zinc-800 px-6 py-4 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <span className="text-2xl">🛡️</span>
          <h1 className="text-xl font-bold">Shadow Admin</h1>
        </div>
        <button
          onClick={() => {
            localStorage.removeItem('admin_token')
            window.location.reload()
          }}
          className="text-zinc-400 hover:text-white text-sm transition"
        >
          退出登录
        </button>
      </header>

      <div className="flex">
        {/* Sidebar */}
        <aside className="w-56 bg-zinc-900/50 min-h-[calc(100vh-61px)] p-4 border-r border-zinc-800">
          <nav className="space-y-1">
            {tabs.map((item) => (
              <button
                key={item.key}
                onClick={() => setTab(item.key)}
                className={`w-full text-left px-4 py-2.5 rounded-lg text-sm font-medium transition ${
                  tab === item.key
                    ? 'bg-indigo-600 text-white'
                    : 'text-zinc-400 hover:bg-zinc-800 hover:text-white'
                }`}
              >
                {item.label}
              </button>
            ))}
          </nav>
        </aside>

        {/* Main */}
        <main className="flex-1 p-6">
          {/* Stats Tab */}
          {tab === 'stats' && (
            <div>
              <h2 className="text-lg font-bold mb-4">数据看板</h2>
              <div className="mb-4 flex items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <span className="text-sm text-zinc-400">时间窗口</span>
                  <Select
                    value={String(statsWindowDays)}
                    onValueChange={(value) => setStatsWindowDays(Number(value))}
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="选择时间窗口" />
                    </SelectTrigger>
                    <SelectContent>
                      {STATS_WINDOW_OPTIONS.map((option) => (
                        <SelectItem key={option} value={String(option)}>
                          最近 {option} 天
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <button
                  onClick={loadStats}
                  disabled={statsLoading}
                  className="text-xs px-3 py-1.5 bg-zinc-800 hover:bg-zinc-700 rounded-md text-zinc-100 disabled:opacity-50"
                >
                  {statsLoading ? '刷新中...' : '刷新'}
                </button>
              </div>

              {statsLoading ? (
                <div className="text-zinc-500 text-sm py-8 text-center">数据加载中…</div>
              ) : !stats ? (
                <div className="text-zinc-500 text-sm py-8 text-center">暂未获取到看板数据</div>
              ) : (
                <>
                  <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                    <StatCard label="总用户数" value={stats.totalUsers} color="text-blue-400" />
                    <StatCard
                      label="在线用户"
                      value={`${stats.onlineUsers} (${((stats.onlineUsers / Math.max(stats.totalUsers, 1)) * 100).toFixed(1)}%)`}
                      color="text-green-400"
                    />
                    <StatCard label="总服务器" value={stats.totalServers} color="text-purple-400" />
                    <StatCard label="总频道数" value={stats.totalChannels} color="text-pink-400" />
                    <StatCard
                      label="总消息数"
                      value={stats.totalMessages}
                      color="text-orange-400"
                    />
                    <StatCard
                      label={`新增用户（近${statsSummary?.trendWindowDays ?? 14}天）`}
                      value={statsSummary?.periodNewUsers ?? 0}
                      color="text-indigo-400"
                    />
                    <StatCard
                      label={`近${statsSummary?.trendWindowDays ?? 14}天消息数`}
                      value={statsSummary?.periodMessages ?? 0}
                      color="text-violet-400"
                    />
                    <StatCard
                      label={`DAU（近${statsSummary?.trendWindowDays ?? 14}天平均）`}
                      value={Math.round(statsSummary?.avgDAU ?? 0)}
                      color="text-cyan-400"
                    />
                    <StatCard
                      label="DAU 占比"
                      value={formatPercent(statsSummary?.dauRatePct)}
                      color="text-sky-300"
                    />
                    <StatCard
                      label="人均消息活跃度"
                      value={statsSummary?.msgPerActiveUser.toFixed(2) ?? '0.00'}
                      color="text-emerald-400"
                    />
                    <StatCard
                      label="邀请码使用率"
                      value={formatPercent(statsSummary?.inviteUseRatePct)}
                      color="text-amber-400"
                    />
                    <StatCard
                      label={`用户增长率（后${Math.floor((statsSummary?.trendWindowDays ?? 14) / 2)}天 vs 前${Math.ceil((statsSummary?.trendWindowDays ?? 14) / 2)}天）`}
                      value={formatPercent(statsSummary?.growthVsPreviousPct)}
                      color="text-purple-300"
                    />
                  </div>

                  {statsSummary && (
                    <div className="grid grid-cols-1 xl:grid-cols-2 gap-4 mt-6">
                      <div className="bg-zinc-900 rounded-xl p-5 border border-zinc-800">
                        <h3 className="text-sm font-bold text-zinc-300 mb-4">用户增长趋势</h3>
                        <div className="h-72">
                          <ResponsiveContainer width="100%" height="100%">
                            <LineChart data={statsSummary.dailyTrendData}>
                              <CartesianGrid
                                stroke="var(--color-border-subtle)"
                                strokeDasharray="3 3"
                              />
                              <XAxis
                                dataKey="date"
                                tickFormatter={formatChartDate}
                                stroke="var(--color-text-secondary)"
                              />
                              <YAxis stroke="var(--color-text-secondary)" />
                              <Tooltip
                                formatter={(value: unknown) => formatTooltipValue(value)}
                                labelFormatter={(value: unknown) => formatTooltipValue(value)}
                                contentStyle={{
                                  backgroundColor: 'var(--color-bg-tertiary)',
                                  borderColor: 'var(--color-border-subtle)',
                                  color: 'var(--color-text-primary)',
                                }}
                              />
                              <Line
                                type="monotone"
                                dataKey="newUsers"
                                name="新增用户"
                                stroke="var(--color-primary)"
                                strokeWidth={2}
                                dot={false}
                              />
                              <Line
                                type="monotone"
                                dataKey="cumulativeUsers"
                                name="累计用户"
                                stroke="var(--color-warning)"
                                strokeWidth={2}
                                dot={false}
                              />
                            </LineChart>
                          </ResponsiveContainer>
                        </div>
                      </div>
                      <div className="bg-zinc-900 rounded-xl p-5 border border-zinc-800">
                        <h3 className="text-sm font-bold text-zinc-300 mb-4">
                          {`活跃度与消息趋势（近${statsSummary?.trendWindowDays ?? 14}天）`}
                        </h3>
                        <div className="h-72">
                          <ResponsiveContainer width="100%" height="100%">
                            <ComposedChart data={statsSummary.dailyTrendData}>
                              <CartesianGrid
                                stroke="var(--color-border-subtle)"
                                strokeDasharray="3 3"
                              />
                              <XAxis
                                dataKey="date"
                                tickFormatter={formatChartDate}
                                stroke="var(--color-text-secondary)"
                              />
                              <YAxis yAxisId="left" stroke="var(--color-text-secondary)" />
                              <YAxis
                                yAxisId="right"
                                orientation="right"
                                stroke="var(--color-text-secondary)"
                              />
                              <Tooltip
                                formatter={(value: unknown) => formatTooltipValue(value)}
                                labelFormatter={(value: unknown) => formatTooltipValue(value)}
                                contentStyle={{
                                  backgroundColor: 'var(--color-bg-tertiary)',
                                  borderColor: 'var(--color-border-subtle)',
                                  color: 'var(--color-text-primary)',
                                }}
                              />
                              <Bar
                                yAxisId="left"
                                dataKey="activeUsers"
                                name="日活用户数"
                                fill="var(--color-success)"
                              />
                              <Line
                                yAxisId="right"
                                type="monotone"
                                dataKey="messages"
                                name="消息数"
                                stroke="var(--color-primary)"
                                strokeWidth={2}
                                dot={false}
                              />
                              <Line
                                yAxisId="right"
                                type="monotone"
                                dataKey="usedInviteCodes"
                                name="邀请码使用"
                                stroke="var(--color-warning)"
                                strokeWidth={2}
                                dot={false}
                              />
                            </ComposedChart>
                          </ResponsiveContainer>
                        </div>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* Invites Tab */}
          {tab === 'invites' && (
            <div>
              <h2 className="text-lg font-bold mb-4">邀请码管理</h2>

              {/* Generate form */}
              <div className="bg-zinc-900 rounded-xl p-4 border border-zinc-800 mb-6 flex items-end gap-4 flex-wrap">
                <div>
                  <label className="block text-xs text-zinc-400 mb-1">生成数量</label>
                  <input
                    type="number"
                    min={1}
                    max={100}
                    value={genCount}
                    onChange={(e) => setGenCount(Number(e.target.value))}
                    className="bg-zinc-800 text-white rounded-lg px-3 py-2 w-24 outline-none focus:ring-2 focus:ring-indigo-500"
                  />
                </div>
                <div className="flex-1 min-w-[200px]">
                  <label className="block text-xs text-zinc-400 mb-1">备注 (可选)</label>
                  <input
                    type="text"
                    value={genNote}
                    onChange={(e) => setGenNote(e.target.value)}
                    placeholder="例如：测试用户"
                    className="w-full bg-zinc-800 text-white rounded-lg px-3 py-2 outline-none focus:ring-2 focus:ring-indigo-500"
                  />
                </div>
                <button
                  onClick={generateCodes}
                  disabled={loading}
                  className="bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-lg px-5 py-2 font-medium transition"
                >
                  {loading ? '生成中...' : '生成邀请码'}
                </button>
              </div>

              {/* Table */}
              <div className="bg-zinc-900 rounded-xl border border-zinc-800 overflow-hidden">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-zinc-800 text-zinc-400 text-left">
                      <th className="px-4 py-3">邀请码</th>
                      <th className="px-4 py-3">状态</th>
                      <th className="px-4 py-3">创建者</th>
                      <th className="px-4 py-3">备注</th>
                      <th className="px-4 py-3">创建时间</th>
                      <th className="px-4 py-3">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {invites.map((inv) => (
                      <tr key={inv.id} className="border-b border-zinc-800/50 hover:bg-zinc-800/30">
                        <td className="px-4 py-3 font-mono font-bold text-amber-400">{inv.code}</td>
                        <td className="px-4 py-3">
                          {inv.usedBy ? (
                            <span className="text-xs bg-zinc-700 text-zinc-300 px-2 py-0.5 rounded-full">
                              已使用
                            </span>
                          ) : inv.isActive ? (
                            <span className="text-xs bg-green-500/20 text-green-400 px-2 py-0.5 rounded-full">
                              可用
                            </span>
                          ) : (
                            <span className="text-xs bg-red-500/20 text-red-400 px-2 py-0.5 rounded-full">
                              已停用
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-zinc-400">
                          {inv.createdByUser?.username ?? '-'}
                        </td>
                        <td className="px-4 py-3 text-zinc-400">{inv.note ?? '-'}</td>
                        <td className="px-4 py-3 text-zinc-500">
                          {inv.createdAt ? new Date(inv.createdAt).toLocaleString() : '-'}
                        </td>
                        <td className="px-4 py-3">
                          {!inv.usedBy && (
                            <button
                              onClick={() => deleteInvite(inv.id)}
                              className="text-red-400 hover:text-red-300 text-xs transition"
                            >
                              删除
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                    {invites.length === 0 && (
                      <tr>
                        <td colSpan={6} className="px-4 py-8 text-center text-zinc-500">
                          暂无邀请码
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
              <CompactPagination
                page={invitePage}
                total={inviteTotal}
                totalPages={inviteTotalPages}
                visibleStart={inviteVisibleStart}
                visibleEnd={inviteVisibleEnd}
                onPageChange={setInvitePage}
              />
            </div>
          )}

          {/* Users Tab */}
          {tab === 'users' && (
            <div>
              <h2 className="text-lg font-bold mb-4">用户管理</h2>
              <div className="mb-4 grid grid-cols-1 lg:grid-cols-6 gap-3">
                <div className="lg:col-span-2">
                  <Search
                    placeholder="搜索用户名 / 昵称 / 邮箱"
                    value={userSearch}
                    onChange={setUserSearch}
                  />
                </div>
                <div>
                  <Select
                    value={userStatusFilter}
                    onValueChange={(value) => setUserStatusFilter(value as UserStatusFilter)}
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="状态筛选" />
                    </SelectTrigger>
                    <SelectContent>
                      {USER_STATUS_OPTIONS.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Select
                    value={userTypeFilter}
                    onValueChange={(value) => setUserTypeFilter(value as UserTypeFilter)}
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="类型筛选" />
                    </SelectTrigger>
                    <SelectContent>
                      {userTypeOptions.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Select
                    value={userSortBy}
                    onValueChange={(value) => setUserSortBy(value as UserSortBy)}
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="排序字段" />
                    </SelectTrigger>
                    <SelectContent>
                      {USER_SORT_OPTIONS.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Select
                    value={userSortOrder}
                    onValueChange={(value) => setUserSortOrder(value as SortOrder)}
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="排序顺序" />
                    </SelectTrigger>
                    <SelectContent>
                      {USER_SORT_ORDER_OPTIONS.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Select
                    value={String(userPageSize)}
                    onValueChange={(value) => setUserPageSize(Number(value))}
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="每页条数" />
                    </SelectTrigger>
                    <SelectContent>
                      {USER_PAGE_SIZE_OPTIONS.map((size) => (
                        <SelectItem key={size} value={String(size)}>
                          {size} 条/页
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <p className="text-xs text-zinc-500 mb-2">
                共 {userTotal} 条
                {userTotal > 0 && `，显示 ${userVisibleStart}-${userVisibleEnd} 条`}
              </p>

              <div className="bg-zinc-900 rounded-xl border border-zinc-800 overflow-hidden">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="text-zinc-400 font-normal uppercase normal-case">
                        用户
                      </TableHead>
                      <TableHead className="text-zinc-400 font-normal uppercase normal-case">
                        邮箱
                      </TableHead>
                      <TableHead className="text-zinc-400 font-normal uppercase normal-case">
                        状态
                      </TableHead>
                      <TableHead className="text-zinc-400 font-normal uppercase normal-case">
                        类型
                      </TableHead>
                      <TableHead className="text-zinc-400 font-normal uppercase normal-case">
                        注册时间
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {userList.map((u) => (
                      <TableRow
                        key={u.id}
                        className="border-b border-zinc-800/50 hover:bg-zinc-800/30"
                      >
                        <TableCell className="px-4 py-3">
                          <div className="flex items-center gap-2">
                            {u.avatarUrl ? (
                              <img src={u.avatarUrl} alt="" className="w-7 h-7 rounded-full" />
                            ) : (
                              <div className="w-7 h-7 rounded-full bg-zinc-700 flex items-center justify-center text-xs">
                                {u.username[0]?.toUpperCase()}
                              </div>
                            )}
                            <div>
                              <p className="font-medium">{u.displayName ?? u.username}</p>
                              <p className="text-xs text-zinc-500">@{u.username}</p>
                            </div>
                          </div>
                        </TableCell>
                        <TableCell className="px-4 py-3 text-zinc-400">{u.email}</TableCell>
                        <TableCell className="px-4 py-3">
                          <span
                            className={`inline-block w-2 h-2 rounded-full mr-1 ${
                              u.status === 'online'
                                ? 'bg-green-400'
                                : u.status === 'idle'
                                  ? 'bg-amber-400'
                                  : 'bg-zinc-500'
                            }`}
                          />
                          {u.status}
                        </TableCell>
                        <TableCell className="px-4 py-3">
                          {u.isBot ? (
                            <span className="text-xs bg-indigo-500/20 text-indigo-400 px-2 py-0.5 rounded-full">
                              {t('bot')}
                            </span>
                          ) : (
                            '用户'
                          )}
                        </TableCell>
                        <TableCell className="px-4 py-3 text-zinc-500">
                          {u.createdAt ? new Date(u.createdAt).toLocaleString() : '-'}
                        </TableCell>
                      </TableRow>
                    ))}
                    {userList.length === 0 && (
                      <TableRow>
                        <TableCell colSpan={5} className="px-4 py-8 text-center text-zinc-500">
                          {userSearch || userStatusFilter !== 'all' || userTypeFilter !== 'all'
                            ? '未匹配到用户'
                            : '暂无用户'}
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
              </div>

              {userTotalPages > 1 && (
                <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
                  <Pagination>
                    <PaginationContent>
                      <PaginationItem>
                        <PaginationPrevious
                          href="#"
                          className={userPage === 1 ? 'pointer-events-none opacity-50' : ''}
                          onClick={(e) => {
                            e.preventDefault()
                            if (userPage === 1) return
                            setUserPage((p) => p - 1)
                          }}
                        />
                      </PaginationItem>

                      {userPaginationFirst > 1 && (
                        <>
                          <PaginationItem>
                            <PaginationLink
                              href="#"
                              isActive={userPage === 1}
                              onClick={(e) => {
                                e.preventDefault()
                                setUserPage(1)
                              }}
                            >
                              1
                            </PaginationLink>
                          </PaginationItem>
                          {userPaginationFirst > 2 && (
                            <PaginationItem>
                              <PaginationEllipsis />
                            </PaginationItem>
                          )}
                        </>
                      )}

                      {userPaginationWindow.map((page) => (
                        <PaginationItem key={page}>
                          <PaginationLink
                            href="#"
                            isActive={userPage === page}
                            onClick={(e) => {
                              e.preventDefault()
                              setUserPage(page)
                            }}
                          >
                            {page}
                          </PaginationLink>
                        </PaginationItem>
                      ))}

                      {userPaginationLast < userTotalPages - 1 && (
                        <PaginationItem>
                          <PaginationEllipsis />
                        </PaginationItem>
                      )}

                      {userPaginationLast !== userTotalPages && (
                        <PaginationItem>
                          <PaginationLink
                            href="#"
                            isActive={userPage === userTotalPages}
                            onClick={(e) => {
                              e.preventDefault()
                              setUserPage(userTotalPages)
                            }}
                          >
                            {userTotalPages}
                          </PaginationLink>
                        </PaginationItem>
                      )}

                      <PaginationItem>
                        <PaginationNext
                          href="#"
                          className={
                            userPage === userTotalPages ? 'pointer-events-none opacity-50' : ''
                          }
                          onClick={(e) => {
                            e.preventDefault()
                            if (userPage === userTotalPages) return
                            setUserPage((p) => p + 1)
                          }}
                        />
                      </PaginationItem>
                    </PaginationContent>
                  </Pagination>
                </div>
              )}
              <div className="mt-2 text-xs text-zinc-500 lg:hidden">共 {userTotalPages} 页</div>
            </div>
          )}

          {/* Servers Tab */}
          {tab === 'servers' && (
            <div>
              {/* Breadcrumb */}
              <div className="flex items-center gap-2 mb-4">
                <button
                  onClick={() => {
                    setSelectedServer(null)
                    setServerChannels([])
                    setChannelTotalCount(0)
                    setChannelPage(1)
                    setSelectedChannel(null)
                    setChannelMessages([])
                    setChannelCursor(null)
                  }}
                  className={`text-lg font-bold ${selectedServer ? 'text-indigo-400 hover:underline cursor-pointer' : 'text-white'}`}
                >
                  服务器管理
                </button>
                {selectedServer && (
                  <>
                    <span className="text-zinc-500">/</span>
                    <button
                      onClick={() => {
                        setSelectedChannel(null)
                        setChannelMessages([])
                        setChannelCursor(null)
                      }}
                      className={`text-lg font-bold ${selectedChannel ? 'text-indigo-400 hover:underline cursor-pointer' : 'text-white'}`}
                    >
                      {selectedServer.name}
                    </button>
                  </>
                )}
                {selectedChannel && (
                  <>
                    <span className="text-zinc-500">/</span>
                    <span className="text-lg font-bold text-white">#{selectedChannel.name}</span>
                  </>
                )}
              </div>

              {/* Messages list */}
              {selectedServer && selectedChannel && (
                <>
                  {channelCursor && (
                    <div className="mb-3">
                      <button
                        onClick={() =>
                          loadChannelMessages(selectedServer.id, selectedChannel.id, channelCursor)
                        }
                        className="text-xs px-3 py-1.5 bg-zinc-800 hover:bg-zinc-700 rounded-md text-zinc-100"
                      >
                        加载更早消息
                      </button>
                    </div>
                  )}
                  <div className="bg-zinc-900 rounded-xl border border-zinc-800 overflow-hidden">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="border-b border-zinc-800 text-zinc-400 text-left">
                          <th className="px-4 py-3">发送者</th>
                          <th className="px-4 py-3">内容</th>
                          <th className="px-4 py-3">时间</th>
                          <th className="px-4 py-3">操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {channelMessages.map((msg) => (
                          <tr
                            key={msg.id}
                            className="border-b border-zinc-800/50 hover:bg-zinc-800/30"
                          >
                            <td className="px-4 py-3 text-zinc-300">
                              {msg.author?.displayName ?? msg.author?.username ?? msg.authorId}
                            </td>
                            <td className="px-4 py-3 text-zinc-300 max-w-sm truncate">
                              {msg.content}
                            </td>
                            <td className="px-4 py-3 text-zinc-500">
                              {msg.createdAt ? new Date(msg.createdAt).toLocaleString() : '-'}
                            </td>
                            <td className="px-4 py-3">
                              <button
                                onClick={() => deleteMessage(msg.id)}
                                className="text-red-400 hover:text-red-300 text-xs transition"
                              >
                                删除
                              </button>
                            </td>
                          </tr>
                        ))}
                        {channelMessages.length === 0 && (
                          <tr>
                            <td colSpan={4} className="px-4 py-8 text-center text-zinc-500">
                              暂无消息
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </>
              )}

              {/* Channels list for a server */}
              {selectedServer && !selectedChannel && (
                <>
                  <div className="bg-zinc-900 rounded-xl border border-zinc-800 overflow-hidden">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="border-b border-zinc-800 text-zinc-400 text-left">
                          <th className="px-4 py-3">频道</th>
                          <th className="px-4 py-3">类型</th>
                          <th className="px-4 py-3">操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {serverChannels.map((ch) => (
                          <tr
                            key={ch.id}
                            className="border-b border-zinc-800/50 hover:bg-zinc-800/30 cursor-pointer"
                            onClick={() => {
                              setSelectedChannel(ch)
                              setChannelMessages([])
                              setChannelCursor(null)
                              loadChannelMessages(selectedServer.id, ch.id)
                            }}
                          >
                            <td className="px-4 py-3">
                              <span className="text-zinc-300 font-medium">#{ch.name}</span>
                            </td>
                            <td className="px-4 py-3 text-zinc-400">{ch.type}</td>
                            <td className="px-4 py-3">
                              <button
                                onClick={(e) => {
                                  e.stopPropagation()
                                  deleteChannel(ch.id)
                                }}
                                className="text-red-400 hover:text-red-300 text-xs transition"
                              >
                                删除
                              </button>
                            </td>
                          </tr>
                        ))}
                        {serverChannels.length === 0 && (
                          <tr>
                            <td colSpan={3} className="px-4 py-8 text-center text-zinc-500">
                              暂无频道
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                  <CompactPagination
                    page={channelPage}
                    total={channelTotal}
                    totalPages={channelTotalPages}
                    visibleStart={channelVisibleStart}
                    visibleEnd={channelVisibleEnd}
                    onPageChange={(page) => {
                      setChannelPage(page)
                    }}
                  />
                </>
              )}

              {/* Server list */}
              {!selectedServer && (
                <>
                  <div className="bg-zinc-900 rounded-xl border border-zinc-800 overflow-hidden">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="border-b border-zinc-800 text-zinc-400 text-left">
                          <th className="px-4 py-3">服务器</th>
                          <th className="px-4 py-3">Slug</th>
                          <th className="px-4 py-3">公开</th>
                          <th className="px-4 py-3">创建时间</th>
                          <th className="px-4 py-3">操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {servers.map((s) => (
                          <tr
                            key={s.id}
                            className="border-b border-zinc-800/50 hover:bg-zinc-800/30 cursor-pointer"
                            onClick={() => {
                              setSelectedServer(s)
                              setSelectedChannel(null)
                              setChannelMessages([])
                              setChannelCursor(null)
                              setChannelPage(1)
                            }}
                          >
                            <td className="px-4 py-3">
                              <div className="flex items-center gap-2">
                                {s.iconUrl ? (
                                  <img src={s.iconUrl} alt="" className="w-7 h-7 rounded-lg" />
                                ) : (
                                  <div className="w-7 h-7 rounded-lg bg-indigo-600 flex items-center justify-center text-xs font-bold">
                                    {s.name[0]?.toUpperCase()}
                                  </div>
                                )}
                                <span className="font-medium">{s.name}</span>
                              </div>
                            </td>
                            <td className="px-4 py-3 text-zinc-400 font-mono">{s.slug ?? '-'}</td>
                            <td className="px-4 py-3">{s.isPublic ? '✅' : '❌'}</td>
                            <td className="px-4 py-3 text-zinc-500">
                              {s.createdAt ? new Date(s.createdAt).toLocaleString() : '-'}
                            </td>
                            <td className="px-4 py-3">
                              <div className="flex gap-2">
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    openEditServer(s)
                                  }}
                                  className="text-indigo-400 hover:text-indigo-300 text-xs transition"
                                >
                                  编辑
                                </button>
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    deleteServer(s.id)
                                  }}
                                  className="text-red-400 hover:text-red-300 text-xs transition"
                                >
                                  删除
                                </button>
                              </div>
                            </td>
                          </tr>
                        ))}
                        {servers.length === 0 && (
                          <tr>
                            <td colSpan={5} className="px-4 py-8 text-center text-zinc-500">
                              暂无服务器
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                  <CompactPagination
                    page={serverPage}
                    total={serverTotal}
                    totalPages={serverTotalPages}
                    visibleStart={serverVisibleStart}
                    visibleEnd={serverVisibleEnd}
                    onPageChange={setServerPage}
                  />
                </>
              )}

              {/* Edit server dialog */}
              {editingServer && (
                <div
                  className="fixed inset-0 bg-black/60 flex items-center justify-center z-50"
                  onClick={() => setEditingServer(null)}
                >
                  <div
                    className="bg-zinc-900 rounded-xl p-6 w-[440px] border border-zinc-800 space-y-4"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <h3 className="text-lg font-bold text-white">编辑服务器</h3>
                    <div>
                      <label className="block text-xs text-zinc-400 mb-1">名称</label>
                      <input
                        type="text"
                        value={editServerForm.name}
                        onChange={(e) => setEditServerForm((f) => ({ ...f, name: e.target.value }))}
                        className="w-full bg-zinc-800 text-white rounded-lg px-3 py-2 outline-none focus:ring-2 focus:ring-indigo-500"
                      />
                    </div>
                    <div>
                      <label className="block text-xs text-zinc-400 mb-1">Slug</label>
                      <input
                        type="text"
                        value={editServerForm.slug}
                        onChange={(e) => setEditServerForm((f) => ({ ...f, slug: e.target.value }))}
                        placeholder="例如: my-server"
                        className="w-full bg-zinc-800 text-white rounded-lg px-3 py-2 outline-none focus:ring-2 focus:ring-indigo-500 font-mono text-sm"
                      />
                    </div>
                    <div>
                      <label className="block text-xs text-zinc-400 mb-1">描述</label>
                      <textarea
                        value={editServerForm.description}
                        onChange={(e) =>
                          setEditServerForm((f) => ({ ...f, description: e.target.value }))
                        }
                        rows={3}
                        placeholder="服务器描述..."
                        className="w-full bg-zinc-800 text-white rounded-lg px-3 py-2 outline-none focus:ring-2 focus:ring-indigo-500 resize-none"
                      />
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-sm text-zinc-300">公开服务器</span>
                      <button
                        type="button"
                        onClick={() => setEditServerForm((f) => ({ ...f, isPublic: !f.isPublic }))}
                        className={`relative w-11 h-6 rounded-full transition-colors ${
                          editServerForm.isPublic ? 'bg-indigo-600' : 'bg-zinc-700'
                        }`}
                      >
                        <span
                          className={`absolute top-0.5 left-0.5 w-5 h-5 bg-white rounded-full transition-transform ${
                            editServerForm.isPublic ? 'translate-x-5' : ''
                          }`}
                        />
                      </button>
                    </div>
                    <div className="flex justify-end gap-3 pt-2">
                      <button
                        onClick={() => setEditingServer(null)}
                        className="px-4 py-2 text-zinc-400 hover:text-white transition"
                      >
                        取消
                      </button>
                      <button
                        onClick={saveEditServer}
                        disabled={!editServerForm.name.trim()}
                        className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg font-medium transition disabled:opacity-50"
                      >
                        保存
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Apps Tab */}
          {tab === 'spaceApps' && <SpaceAppsTab />}

          {/* Bots Tab */}
          {tab === 'bots' && (
            <div>
              <h2 className="text-lg font-bold mb-4">{t('botManagement')}</h2>
              <div className="flex flex-wrap gap-2 mb-4">
                <Search value={botSearch} onChange={setBotSearch} placeholder={t('searchBots')} />
                <Select
                  value={botStatusFilter}
                  onValueChange={(v: string) => setBotStatusFilter(v as BotStatusFilter)}
                >
                  <SelectTrigger className="w-36">
                    <SelectValue placeholder="状态筛选" />
                  </SelectTrigger>
                  <SelectContent>
                    {AGENT_STATUS_OPTIONS.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select
                  value={botSortBy}
                  onValueChange={(v: string) => setBotSortBy(v as BotSortBy)}
                >
                  <SelectTrigger className="w-36">
                    <SelectValue placeholder="排序字段" />
                  </SelectTrigger>
                  <SelectContent>
                    {AGENT_SORT_OPTIONS.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select
                  value={botSortOrder}
                  onValueChange={(v: string) => setBotSortOrder(v as SortOrder)}
                >
                  <SelectTrigger className="w-28">
                    <SelectValue placeholder="排序顺序" />
                  </SelectTrigger>
                  <SelectContent>
                    {AGENT_SORT_ORDER_OPTIONS.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select
                  value={String(botPageSize)}
                  onValueChange={(v: string) => {
                    const value = Number(v)
                    if (Number.isInteger(value)) {
                      setBotPageSize(value)
                    }
                  }}
                >
                  <SelectTrigger className="w-28">
                    <SelectValue placeholder="每页条数" />
                  </SelectTrigger>
                  <SelectContent>
                    {AGENT_PAGE_SIZE_OPTIONS.map((size) => (
                      <SelectItem key={size} value={String(size)}>
                        {size}/页
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="text-sm text-zinc-400 mb-3">
                {botTotal > 0
                  ? `共 ${botTotal} 条，当前 ${botVisibleStart}-${botVisibleEnd} 条`
                  : '暂无数据'}
              </div>

              <div className="bg-zinc-900 rounded-xl border border-zinc-800 overflow-hidden">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="text-zinc-400 font-normal uppercase normal-case">
                        {t('bot')}
                      </TableHead>
                      <TableHead className="text-zinc-400 font-normal uppercase normal-case">
                        所有者
                      </TableHead>
                      <TableHead className="text-zinc-400 font-normal uppercase normal-case">
                        引擎
                      </TableHead>
                      <TableHead className="text-zinc-400 font-normal uppercase normal-case">
                        状态
                      </TableHead>
                      <TableHead className="text-zinc-400 font-normal uppercase normal-case">
                        更新时间
                      </TableHead>
                      <TableHead className="text-zinc-400 font-normal uppercase normal-case">
                        操作
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {botList.map((bot) => (
                      <TableRow
                        key={bot.id}
                        className="border-b border-zinc-800/50 hover:bg-zinc-800/30"
                      >
                        <TableCell className="px-4 py-3">
                          <div className="flex items-center gap-2">
                            {bot.botUser?.avatarUrl ? (
                              <img
                                src={bot.botUser.avatarUrl}
                                alt=""
                                className="w-7 h-7 rounded-full"
                              />
                            ) : (
                              <div className="w-7 h-7 rounded-full bg-purple-600 flex items-center justify-center text-xs font-bold">
                                {(bot.botUser?.displayName ?? 'A')[0]?.toUpperCase()}
                              </div>
                            )}
                            <div>
                              <p className="font-medium">
                                {bot.botUser?.displayName ?? bot.botUser?.username ?? t('bot')}
                              </p>
                              <p className="text-xs text-zinc-500">
                                @{bot.botUser?.username ?? '—'}
                              </p>
                            </div>
                            <span className="text-[10px] bg-indigo-500/20 text-indigo-400 px-1.5 py-0.5 rounded-full font-bold">
                              {t('bot')}
                            </span>
                          </div>
                        </TableCell>
                        <TableCell className="px-4 py-3 text-zinc-400">
                          {bot.owner ? (
                            <span>@{bot.owner.username}</span>
                          ) : (
                            <span className="text-zinc-600">—</span>
                          )}
                        </TableCell>
                        <TableCell className="px-4 py-3 text-zinc-400 font-mono text-xs">
                          {bot.kernelType}
                        </TableCell>
                        <TableCell className="px-4 py-3">
                          <span
                            className={`text-xs px-2 py-0.5 rounded-full ${
                              bot.status === 'running'
                                ? 'bg-green-500/20 text-green-400'
                                : bot.status === 'error'
                                  ? 'bg-red-500/20 text-red-400'
                                  : 'bg-zinc-700 text-zinc-300'
                            }`}
                          >
                            {bot.status === 'running'
                              ? '在线'
                              : bot.status === 'error'
                                ? '异常'
                                : '离线'}
                          </span>
                        </TableCell>
                        <TableCell className="px-4 py-3 text-zinc-500">
                          {bot.updatedAt ? new Date(bot.updatedAt).toLocaleString() : '—'}
                        </TableCell>
                        <TableCell className="px-4 py-3">
                          <button
                            onClick={() => deleteBot(bot.id)}
                            className="text-red-400 hover:text-red-300 text-xs transition"
                          >
                            {t('remove')}
                          </button>
                        </TableCell>
                      </TableRow>
                    ))}
                    {botList.length === 0 && (
                      <TableRow>
                        <TableCell colSpan={6} className="px-4 py-8 text-center text-zinc-500">
                          {t('noBots')}
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
              </div>
              {botTotal > 0 && (
                <div className="mt-4 flex items-center justify-between">
                  <p className="text-xs text-zinc-500">
                    第 {botPage} / {botTotalPages} 页
                  </p>
                  <Pagination>
                    <PaginationContent>
                      <PaginationItem>
                        <PaginationPrevious
                          href="#"
                          onClick={(e) => {
                            e.preventDefault()
                            if (botPage > 1) setBotPage(botPage - 1)
                          }}
                          className={botPage <= 1 ? 'pointer-events-none opacity-50' : ''}
                        />
                      </PaginationItem>
                      {botPaginationFirst > 1 && (
                        <PaginationItem>
                          <PaginationLink href="#" onClick={() => setBotPage(1)}>
                            1
                          </PaginationLink>
                        </PaginationItem>
                      )}
                      {botPaginationFirst > 2 && (
                        <PaginationItem>
                          <PaginationEllipsis />
                        </PaginationItem>
                      )}
                      {botPaginationWindow.map((page) => (
                        <PaginationItem key={page}>
                          <PaginationLink
                            href="#"
                            isActive={page === botPage}
                            onClick={() => setBotPage(page)}
                          >
                            {page}
                          </PaginationLink>
                        </PaginationItem>
                      ))}
                      {botPaginationLast < botTotalPages - 1 && (
                        <PaginationItem>
                          <PaginationEllipsis />
                        </PaginationItem>
                      )}
                      {botPaginationLast !== botTotalPages && (
                        <PaginationItem>
                          <PaginationLink href="#" onClick={() => setBotPage(botTotalPages)}>
                            {botTotalPages}
                          </PaginationLink>
                        </PaginationItem>
                      )}
                      <PaginationItem>
                        <PaginationNext
                          href="#"
                          onClick={(e) => {
                            e.preventDefault()
                            if (botPage < botTotalPages) setBotPage(botPage + 1)
                          }}
                          className={
                            botPage >= botTotalPages ? 'pointer-events-none opacity-50' : ''
                          }
                        />
                      </PaginationItem>
                    </PaginationContent>
                  </Pagination>
                </div>
              )}
              {botTotal === 0 && (
                <div className="mt-4 text-xs text-zinc-500 text-center">暂无数据</div>
              )}
            </div>
          )}
          {/* Password Logs Tab */}
          {tab === 'passwordLogs' && (
            <div>
              <h2 className="text-lg font-bold mb-4">密码修改日志</h2>
              <p className="text-zinc-400 text-sm mb-4">
                记录所有用户的密码修改操作，包括成功和失败的尝试。
              </p>
              <div className="bg-zinc-900 rounded-xl border border-zinc-800 overflow-hidden">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-zinc-800 text-zinc-400 text-left">
                      <th className="px-4 py-3">用户</th>
                      <th className="px-4 py-3">状态</th>
                      <th className="px-4 py-3">IP 地址</th>
                      <th className="px-4 py-3">User Agent</th>
                      <th className="px-4 py-3">时间</th>
                    </tr>
                  </thead>
                  <tbody>
                    {passwordLogs.map((log) => (
                      <tr key={log.id} className="border-b border-zinc-800/50 hover:bg-zinc-800/30">
                        <td className="px-4 py-3">
                          {log.user ? (
                            <div>
                              <p className="font-medium">
                                {log.user.displayName ?? log.user.username}
                              </p>
                              <p className="text-xs text-zinc-500">{log.user.email}</p>
                            </div>
                          ) : (
                            <span className="text-zinc-500">未知用户</span>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          {log.success ? (
                            <span className="text-xs bg-green-500/20 text-green-400 px-2 py-0.5 rounded-full">
                              成功
                            </span>
                          ) : (
                            <div>
                              <span className="text-xs bg-red-500/20 text-red-400 px-2 py-0.5 rounded-full">
                                失败
                              </span>
                              {log.failureReason && (
                                <p className="text-xs text-red-300 mt-1">{log.failureReason}</p>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-3 text-zinc-400 font-mono text-xs">
                          {log.ipAddress ?? '—'}
                        </td>
                        <td className="px-4 py-3 text-zinc-500 text-xs max-w-xs truncate">
                          {log.userAgent ?? '—'}
                        </td>
                        <td className="px-4 py-3 text-zinc-500">
                          {log.createdAt ? new Date(log.createdAt).toLocaleString() : '—'}
                        </td>
                      </tr>
                    ))}
                    {passwordLogs.length === 0 && (
                      <tr>
                        <td colSpan={5} className="px-4 py-8 text-center text-zinc-500">
                          暂无密码修改记录
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
              <CompactPagination
                page={passwordLogPage}
                total={passwordLogTotal}
                totalPages={passwordLogTotalPages}
                visibleStart={passwordLogVisibleStart}
                visibleEnd={passwordLogVisibleEnd}
                onPageChange={setPasswordLogPage}
              />
            </div>
          )}
          {/* Config Platform Tab */}
          {tab === 'config' && <ConfigManagementPage />}
        </main>
      </div>
    </div>
  )
}

/* ── Root ────────────────────────────────────────────── */
export function DashboardPage() {
  const [authed, setAuthed] = useState(!!localStorage.getItem('admin_token'))

  if (!authed) {
    return <LoginPanel onLogin={() => setAuthed(true)} />
  }

  return <DashboardContent />
}
