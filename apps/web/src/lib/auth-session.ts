import { useAuthStore } from '../stores/auth.store'
import { useChatStore } from '../stores/chat.store'
import { getApiUrl } from './api-url'
import { currentAppRedirect } from './auth-redirect'
import {
  DESKTOP_COMMUNITY_AUTH_UPDATED_EVENT,
  type DesktopCommunityAuthSyncReason,
  readDesktopCommunityAuthTokens,
  syncDesktopCommunityAuthToken,
} from './desktop-community-auth'
import { queryClient } from './query-client'
import { disconnectSocket } from './socket'

export type AuthenticatedUser = {
  id: string
  email: string
  username: string
  displayName: string | null
  avatarUrl: string | null
  status?: string
  membership?: {
    status: string
    tier?: {
      id: string
      level: number
      label: string
      capabilities: string[]
    }
    level?: number
    isMember: boolean
    memberSince?: string | null
    inviteCodeId?: string | null
    capabilities: string[]
  }
}

export type AuthenticatedSession = {
  user: AuthenticatedUser
  accessToken: string
  refreshToken: string
}

type StoredTokens = {
  accessToken: string
  refreshToken: string
}

type CurrentUserResult =
  | { status: 'authenticated'; user: AuthenticatedUser }
  | { status: 'unauthorized'; code?: string }
  | { status: 'unavailable' }

type TokenRefreshResult =
  | { status: 'refreshed'; tokens: StoredTokens }
  | { status: 'auth-failed'; code?: string }
  | { status: 'unavailable' }

type SessionContext = StoredTokens & {
  accountId?: string
  shared: boolean
  validation?: Promise<AuthenticatedUser | null>
  refresh?: Promise<TokenRefreshResult>
}

// A rotation updates this context. A login, logout, or external credential change
// replaces it so pending requests cannot retry or clear another session.
let activeSession: SessionContext | undefined
let desktopAuthStateListenerInstalled = false
let cachedAuthenticatedSession: { accessToken: string; user: AuthenticatedUser } | null = null

export const AUTH_ME_QUERY_KEY = ['me'] as const

const TERMINAL_SESSION_ERROR_CODES = new Set([
  'SESSION_REVOKED',
  'REFRESH_TOKEN_INVALID',
  'REFRESH_TOKEN_REVOKED',
])

export class AuthSessionUnavailableError extends Error {
  status = 503
  code = 'AUTH_SESSION_UNAVAILABLE'

  constructor() {
    super('Authentication session is temporarily unavailable')
    this.name = 'AuthSessionUnavailableError'
  }
}

export function isAuthSessionUnavailableError(
  error: unknown,
): error is AuthSessionUnavailableError {
  return error instanceof AuthSessionUnavailableError
}

function isAuthPath(pathname: string) {
  return pathname.startsWith('/app/login') || pathname.startsWith('/app/register')
}

function authStorage(): Storage | null {
  return typeof window === 'undefined' ? null : window.localStorage
}

export function requestSession(): SessionContext {
  const storage = authStorage()
  const shared = import.meta.env.VITE_SHADOW_ACCOUNT === 'true'
  const accessToken = shared ? '' : (storage?.getItem('accessToken') ?? '')
  const refreshToken = shared ? '' : (storage?.getItem('refreshToken') ?? '')
  const accountId = useAuthStore.getState().user?.id
  if (
    !activeSession ||
    activeSession.accountId !== accountId ||
    activeSession.shared !== shared ||
    activeSession.accessToken !== accessToken ||
    activeSession.refreshToken !== refreshToken
  ) {
    activeSession = { accountId, shared, accessToken, refreshToken }
  }
  return activeSession
}

export function matchesSession(session: SessionContext) {
  if (session !== requestSession()) return false
  const state = useAuthStore.getState()
  // Another tab may have replaced storage before this tab's account changed.
  return (
    session.shared ||
    !state.user ||
    !state.isAuthenticated ||
    (state.accessToken ?? '') === session.accessToken
  )
}

export function deviceNameHeader() {
  return typeof navigator !== 'undefined' ? navigator.platform || 'Shadow Web' : 'Shadow Web'
}

function cacheAuthenticatedSession(user: AuthenticatedUser, accessToken: string) {
  cachedAuthenticatedSession = { accessToken, user }
  queryClient.setQueryData(AUTH_ME_QUERY_KEY, user)
}

function markAuthenticated(user: AuthenticatedUser, accessToken: string) {
  syncDesktopCommunityAuthToken(accessToken, undefined, 'sync')
  useAuthStore.setState({ user, accessToken, isAuthenticated: true })
  cacheAuthenticatedSession(user, accessToken)
}

function isCurrentAuthenticatedSession(accessToken: string): boolean {
  const state = useAuthStore.getState()
  return Boolean(state.isAuthenticated && state.user && state.accessToken === accessToken)
}

function cachedAuthenticatedUserForToken(accessToken: string): AuthenticatedUser | null {
  if (!accessToken) return null
  if (cachedAuthenticatedSession?.accessToken !== accessToken) return null
  useAuthStore.setState({
    user: cachedAuthenticatedSession.user,
    accessToken,
    isAuthenticated: true,
  })
  queryClient.setQueryData(AUTH_ME_QUERY_KEY, cachedAuthenticatedSession.user)
  return cachedAuthenticatedSession.user
}

export function getCachedAuthenticatedUser(): AuthenticatedUser | null {
  const state = useAuthStore.getState()
  const accessToken = authStorage()?.getItem('accessToken') ?? state.accessToken ?? ''
  return cachedAuthenticatedUserForToken(accessToken)
}

export function hasStoredAuthSession(): boolean {
  const state = useAuthStore.getState()
  const storage = authStorage()
  return Boolean(
    storage?.getItem('accessToken') ||
      storage?.getItem('refreshToken') ||
      state.accessToken ||
      state.isAuthenticated,
  )
}

export function isTerminalSessionErrorCode(code?: string) {
  return Boolean(code && TERMINAL_SESSION_ERROR_CODES.has(code))
}

export async function readResponseBody(response: Response): Promise<unknown> {
  const contentType = response.headers.get('Content-Type') ?? ''
  return contentType.includes('application/json')
    ? response.json().catch(() => ({}))
    : response.text().catch(() => '')
}

function readErrorCode(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined
  const code = (body as Record<string, unknown>).code
  return typeof code === 'string' ? code : undefined
}

async function fetchCurrentUser(accessToken: string): Promise<CurrentUserResult> {
  try {
    const response = await fetch(getApiUrl('/api/auth/me'), {
      headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : {},
    })

    if (response.status === 401) {
      return { status: 'unauthorized', code: readErrorCode(await readResponseBody(response)) }
    }
    if (!response.ok) return { status: 'unavailable' }
    return { status: 'authenticated', user: (await response.json()) as AuthenticatedUser }
  } catch {
    return { status: 'unavailable' }
  }
}

async function rotateTokens(session: SessionContext): Promise<TokenRefreshResult> {
  try {
    let { refreshToken } = session
    if (!refreshToken) {
      const desktop = await readDesktopCommunityAuthTokens()
      if (
        requestSession() !== session ||
        (session.accessToken && desktop.accessToken && desktop.accessToken !== session.accessToken)
      ) {
        return { status: 'unavailable' }
      }
      refreshToken = desktop.refreshToken
    }
    if (!refreshToken) return { status: 'auth-failed' }

    const response = await fetch(getApiUrl('/api/auth/refresh'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-shadow-device-name': deviceNameHeader() },
      body: JSON.stringify({ refreshToken }),
    })
    if (!response.ok) {
      if (response.status >= 500 || response.status === 404) return { status: 'unavailable' }
      const code = readErrorCode(await readResponseBody(response))
      return response.status === 401 || isTerminalSessionErrorCode(code)
        ? { status: 'auth-failed', code }
        : { status: 'unavailable' }
    }
    const data = (await response.json()) as StoredTokens
    if (
      requestSession() !== session ||
      typeof data?.accessToken !== 'string' ||
      !data.accessToken.trim() ||
      typeof data.refreshToken !== 'string' ||
      !data.refreshToken.trim()
    ) {
      return { status: 'unavailable' }
    }
    const previous = session.accessToken
    authStorage()?.setItem('accessToken', data.accessToken)
    authStorage()?.setItem('refreshToken', data.refreshToken)
    session.accessToken = data.accessToken
    session.refreshToken = data.refreshToken
    if (previous && useAuthStore.getState().accessToken === previous) {
      useAuthStore.setState({ accessToken: data.accessToken })
    }
    syncDesktopCommunityAuthToken(data.accessToken, data.refreshToken, 'refresh')
    return { status: 'refreshed', tokens: data }
  } catch {
    return { status: 'unavailable' }
  }
}

export async function refreshStoredTokens(
  session: SessionContext,
  attempted: string,
): Promise<TokenRefreshResult> {
  if (requestSession() !== session || session.shared) return { status: 'unavailable' }
  // A late 401 may refer to the credential that another request just rotated.
  if (session.accessToken && attempted !== session.accessToken) {
    return {
      status: 'refreshed',
      tokens: { accessToken: session.accessToken, refreshToken: session.refreshToken },
    }
  }
  session.refresh ??= rotateTokens(session).finally(() => {
    session.refresh = undefined
  })
  return session.refresh
}

export async function signOutAccount() {
  const session = requestSession()
  if (import.meta.env.VITE_SHADOW_ACCOUNT === 'true') {
    const result = await fetch('/api/auth/sign-out', {
      method: 'POST',
      credentials: 'same-origin',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
    if (!result.ok || (await result.json())?.success !== true) throw Error('Sign out unavailable')
  } else if (session.accountId) {
    // Use the same refreshed credential as other device operations. Closing a tab
    // only disconnects its socket, while an explicit logout revokes this device.
    const { fetchApi } = await import('./api')
    if (requestSession() !== session) return
    const sessions = await fetchApi<Array<{ id: string; current: boolean }>>('/api/auth/sessions')
    if (requestSession() !== session) return
    const current = sessions.find((session) => session.current)
    if (!current) throw Error('Sign out unavailable')
    const result = await fetchApi<{ ok: boolean }>(
      '/api/auth/sessions/' + encodeURIComponent(current.id),
      { method: 'DELETE' },
    )
    if (result.ok !== true) throw Error('Sign out unavailable')
  }
  if (requestSession() !== session) return
  clearAuthenticatedSession({ syncDesktop: true, desktopReason: 'logout' })
}

export function clearAuthenticatedSession(options?: {
  redirectToLogin?: boolean
  redirect?: string
  syncDesktop?: boolean
  desktopReason?: Extract<DesktopCommunityAuthSyncReason, 'logout' | 'revoked'>
}) {
  activeSession = undefined
  cachedAuthenticatedSession = null
  if (typeof window !== 'undefined') {
    disconnectSocket()
  }
  useAuthStore.getState().logout({
    syncDesktop: options?.syncDesktop ?? false,
    desktopReason: options?.desktopReason,
  })

  if (
    options?.redirectToLogin &&
    typeof window !== 'undefined' &&
    !isAuthPath(window.location.pathname)
  ) {
    const redirect = options.redirect ?? `${window.location.pathname}${window.location.search}`
    window.location.href = `/app/login?redirect=${encodeURIComponent(redirect)}`
  }
}

function currentAuthenticatedUser() {
  const state = useAuthStore.getState()
  const session = requestSession()
  return state.isAuthenticated &&
    (session.shared || (session.accessToken && state.accessToken === session.accessToken))
    ? state.user
    : null
}

async function validateStoredSession(session: SessionContext): Promise<AuthenticatedUser | null> {
  if (session.shared) {
    const current = await fetchCurrentUser('')
    if (session !== requestSession()) return currentAuthenticatedUser()
    if (current.status === 'unavailable') throw new AuthSessionUnavailableError()
    if (current.status !== 'authenticated') {
      clearAuthenticatedSession()
      return null
    }
    const prior = useAuthStore.getState()
    if (prior.accessToken || (prior.user && prior.user.id !== current.user.id)) {
      clearAuthenticatedSession()
    }
    authStorage()?.removeItem('accessToken')
    authStorage()?.removeItem('refreshToken')
    useAuthStore.setState({ user: current.user, accessToken: null, isAuthenticated: true })
    queryClient.setQueryData(AUTH_ME_QUERY_KEY, current.user)
    return current.user
  }

  if (!session.accessToken && !session.refreshToken) {
    const desktop = await readDesktopCommunityAuthTokens()
    if (session !== requestSession()) return currentAuthenticatedUser()
    if (!desktop.accessToken && !desktop.refreshToken) {
      clearAuthenticatedSession()
      return null
    }
    if (desktop.accessToken) authStorage()?.setItem('accessToken', desktop.accessToken)
    if (desktop.refreshToken) authStorage()?.setItem('refreshToken', desktop.refreshToken)
    session.accessToken = desktop.accessToken
    session.refreshToken = desktop.refreshToken
  }

  const attempted = session.accessToken
  let current: CurrentUserResult = attempted
    ? await fetchCurrentUser(attempted)
    : { status: 'unauthorized' }
  if (session !== requestSession()) return currentAuthenticatedUser()
  if (current.status === 'unauthorized' && !isTerminalSessionErrorCode(current.code)) {
    const refreshed = await refreshStoredTokens(session, attempted)
    if (session !== requestSession()) return currentAuthenticatedUser()
    if (refreshed.status === 'refreshed') {
      current = await fetchCurrentUser(session.accessToken)
      if (session !== requestSession()) return currentAuthenticatedUser()
    } else if (refreshed.status === 'unavailable') {
      current = { status: 'unavailable' }
    }
  }
  if (current.status === 'unavailable') {
    const existingUser = currentAuthenticatedUser()
    if (existingUser) return existingUser
    throw new AuthSessionUnavailableError()
  }
  if (current.status === 'unauthorized') {
    clearAuthenticatedSession({ syncDesktop: true, desktopReason: 'revoked' })
    return null
  }
  if (session.accountId && session.accountId !== current.user.id) {
    disconnectSocket()
    useChatStore.getState().setActiveServer(null)
    queryClient.clear()
    activeSession = undefined
  }
  session.accountId = current.user.id
  markAuthenticated(current.user, session.accessToken)
  return current.user
}

export function ensureAuthenticatedSession(): Promise<AuthenticatedUser | null> {
  const session = requestSession()
  const cachedUser = !session.shared && cachedAuthenticatedUserForToken(session.accessToken)
  if (cachedUser) return Promise.resolve(cachedUser)
  session.validation ??= validateStoredSession(session).finally(() => {
    session.validation = undefined
  })
  return session.validation
}

export function applyAuthenticatedSession(session: AuthenticatedSession) {
  activeSession = undefined
  useChatStore.getState().setActiveServer(null)
  queryClient.removeQueries()
  queryClient.clear()
  if (import.meta.env.VITE_SHADOW_ACCOUNT === 'true') {
    cachedAuthenticatedSession = null
    authStorage()?.removeItem('accessToken')
    authStorage()?.removeItem('refreshToken')
    useAuthStore.setState({ user: session.user, accessToken: null, isAuthenticated: true })
    queryClient.setQueryData(AUTH_ME_QUERY_KEY, session.user)
    return
  }
  useAuthStore.getState().setAuth(session.user, session.accessToken, session.refreshToken)
  cacheAuthenticatedSession(session.user, session.accessToken)
}

export function installDesktopCommunityAuthStateListener(): void {
  if (desktopAuthStateListenerInstalled || typeof window === 'undefined') return
  desktopAuthStateListenerInstalled = true
  window.addEventListener(DESKTOP_COMMUNITY_AUTH_UPDATED_EVENT, (event) => {
    const detail =
      event instanceof CustomEvent && detailIsAuthUpdate(event.detail) ? event.detail : null
    if (!detail || import.meta.env.VITE_SHADOW_ACCOUNT === 'true') return
    if (!detail.authenticated || !detail.accessToken) {
      if (detail.reason !== 'logout' && detail.reason !== 'revoked') return
      clearAuthenticatedSession({
        redirectToLogin: true,
        redirect: currentAppRedirect(),
        syncDesktop: false,
      })
      return
    }
    const alreadyAuthenticated = isCurrentAuthenticatedSession(detail.accessToken)
    if (!detail.refreshToken && authStorage()?.getItem('accessToken') !== detail.accessToken) {
      authStorage()?.removeItem('refreshToken')
    }
    authStorage()?.setItem('accessToken', detail.accessToken)
    if (detail.refreshToken) authStorage()?.setItem('refreshToken', detail.refreshToken)
    if (alreadyAuthenticated) return
    void ensureAuthenticatedSession()
  })
}

function detailIsAuthUpdate(value: unknown): value is {
  accessToken: string
  refreshToken?: string
  authenticated: boolean
  reason?: string
} {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (
    typeof record.authenticated === 'boolean' &&
    (typeof record.accessToken === 'string' || record.accessToken === undefined) &&
    (typeof record.refreshToken === 'string' || record.refreshToken === undefined)
  )
}
