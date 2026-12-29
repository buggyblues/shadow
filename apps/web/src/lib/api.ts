import { getApiUrl } from './api-url'
import { currentAppRedirect } from './auth-redirect'
import {
  clearAuthenticatedSession,
  deviceNameHeader,
  isTerminalSessionErrorCode,
  matchesSession,
  readResponseBody,
  refreshStoredTokens,
  requestSession,
} from './auth-session'
import i18n from './i18n'
import { requestInviteCodeForApiError } from './invite-code-gate'

export class ApiError extends Error {
  status: number
  code?: string
  capability?: string
  membership?: unknown
  requiredAmount?: number
  balance?: number
  shortfall?: number
  nextAction?: string
  params?: Record<string, unknown>

  constructor(
    message: string,
    input: {
      status: number
      code?: string
      capability?: string
      membership?: unknown
      requiredAmount?: number
      balance?: number
      shortfall?: number
      nextAction?: string
      params?: Record<string, unknown>
    },
  ) {
    super(message)
    this.name = 'ApiError'
    this.status = input.status
    this.code = input.code
    this.capability = input.capability
    this.membership = input.membership
    this.requiredAmount = input.requiredAmount
    this.balance = input.balance
    this.shortfall = input.shortfall
    this.nextAction = input.nextAction
    this.params = input.params
  }
}

function getTestFetchApiMock():
  | ((path: string, options?: RequestInit) => Promise<unknown> | unknown)
  | null {
  const candidate = (globalThis as { __SHADOW_FETCH_API_MOCK__?: unknown })
    .__SHADOW_FETCH_API_MOCK__
  return typeof candidate === 'function'
    ? (candidate as (path: string, options?: RequestInit) => Promise<unknown> | unknown)
    : null
}

function isAuthEntryEndpoint(path: string) {
  return (
    path.endsWith('/auth/login') ||
    path.endsWith('/auth/register') ||
    path.includes('/auth/email/') ||
    path.includes('/auth/password-reset/') ||
    path.endsWith('/auth/google/id-token')
  )
}

function isInviteRedeemEndpoint(path: string) {
  return path.endsWith('/membership/redeem-invite')
}

function clearAuthState(options: { syncDesktop?: boolean } = {}) {
  clearAuthenticatedSession({
    redirectToLogin: true,
    redirect: currentAppRedirect(),
    syncDesktop: options.syncDesktop ?? true,
    desktopReason: 'revoked',
  })
}

function buildApiError(response: Response, body: unknown) {
  let errorMessage = `Request failed (${response.status})`
  let code: string | undefined
  let capability: string | undefined
  let membership: unknown
  let requiredAmount: number | undefined
  let balance: number | undefined
  let shortfall: number | undefined
  let nextAction: string | undefined
  let params: Record<string, unknown> | undefined
  if (typeof body === 'object' && body !== null) {
    const b = body as Record<string, unknown>
    if (typeof b.code === 'string') code = b.code
    if (b.params && typeof b.params === 'object' && !Array.isArray(b.params)) {
      params = b.params as Record<string, unknown>
    }
    if (typeof b.capability === 'string') capability = b.capability
    if ('membership' in b) membership = b.membership
    if (typeof b.requiredAmount === 'number') requiredAmount = b.requiredAmount
    if (typeof b.balance === 'number') balance = b.balance
    if (typeof b.shortfall === 'number') shortfall = b.shortfall
    if (typeof b.nextAction === 'string') nextAction = b.nextAction
    if (typeof b.detail === 'string') {
      // Beta: show server error detail for easier debugging
      errorMessage = b.detail
    } else if (typeof b.error === 'string') {
      errorMessage = b.error
    } else if (
      b.error &&
      typeof b.error === 'object' &&
      Array.isArray((b.error as { issues?: unknown }).issues)
    ) {
      // Zod validation error
      const issues = (b.error as { issues: { message: string }[] }).issues
      errorMessage = issues.map((i) => i.message).join('; ')
    } else if (typeof b.message === 'string') {
      errorMessage = b.message
    }
  } else if (typeof body === 'string' && body) {
    errorMessage = body
  }

  return new ApiError(errorMessage, {
    status: response.status,
    code,
    capability,
    membership,
    requiredAmount,
    balance,
    shortfall,
    nextAction,
    params,
  })
}

async function fetchApiResponseInternal(
  path: string,
  options: RequestInit | undefined,
  context: { inviteRetry?: boolean } = {},
): Promise<Response> {
  const testMock = getTestFetchApiMock()
  if (testMock) {
    const payload = await testMock(path, options)
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  const session = requestSession()
  const token = session.accessToken
  const checkSession = () => {
    if (!matchesSession(session) && !isAuthEntryEndpoint(path)) {
      throw new ApiError('Session changed', { status: 409, code: 'SESSION_CHANGED' })
    }
  }
  checkSession()
  const isFormData = options?.body instanceof FormData
  const headers: Record<string, string> = {
    ...(options?.body && !isFormData ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    'Accept-Language': i18n.language || 'zh-CN',
    'x-shadow-device-name': deviceNameHeader(),
    ...((options?.headers as Record<string, string>) ?? {}),
  }

  let response = await fetch(getApiUrl(path), {
    ...options,
    headers,
  })

  checkSession()
  let authFailed = false
  if (response.status === 401 && !isAuthEntryEndpoint(path) && !session.shared) {
    const refreshResult = await refreshStoredTokens(session, token)
    checkSession()
    authFailed = refreshResult.status === 'auth-failed'
    if (refreshResult.status === 'refreshed') {
      headers.Authorization = `Bearer ${session.accessToken}`
      response = await fetch(getApiUrl(path), {
        ...options,
        headers,
      })
    }
  }

  if (!response.ok) {
    const apiError = buildApiError(response, await readResponseBody(response))
    checkSession()
    if (
      response.status === 401 &&
      !isAuthEntryEndpoint(path) &&
      (authFailed || isTerminalSessionErrorCode(apiError.code))
    ) {
      clearAuthState()
    }
    if (
      apiError.code === 'INVITE_REQUIRED' &&
      !context.inviteRetry &&
      !isInviteRedeemEndpoint(path)
    ) {
      try {
        await requestInviteCodeForApiError({
          error: apiError,
          path,
          method: options?.method?.toUpperCase() ?? 'GET',
        })
      } catch {
        throw apiError
      }
      checkSession()
      return fetchApiResponseInternal(path, options, { inviteRetry: true })
    }
    throw apiError
  }

  checkSession()
  return response
}

export async function fetchApiResponse(path: string, options?: RequestInit): Promise<Response> {
  return fetchApiResponseInternal(path, options)
}

// Generic fetch helper
export async function fetchApi<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetchApiResponse(path, options)

  return response.json() as Promise<T>
}
