/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useAuthStore } from '../stores/auth.store'
import { fetchApi } from './api'
import {
  AuthSessionUnavailableError,
  applyAuthenticatedSession,
  clearAuthenticatedSession,
  ensureAuthenticatedSession,
  installDesktopCommunityAuthStateListener,
  signOutAccount,
} from './auth-session'
import { DESKTOP_COMMUNITY_AUTH_UPDATED_EVENT } from './desktop-community-auth'
import { queryClient } from './query-client'
import { disconnectSocket } from './socket'

vi.mock('./socket', () => ({
  disconnectSocket: vi.fn(),
}))

const user = {
  id: 'user-1',
  email: 'admin@shadowob.app',
  username: 'admin',
  displayName: 'Admin',
  avatarUrl: null,
}

function deferredResponse() {
  let resolve!: (response: Response) => void
  const promise = new Promise<Response>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function jsonResponse(body: unknown, init?: ResponseInit) {
  return new Response(JSON.stringify(body), {
    headers: { 'Content-Type': 'application/json' },
    ...init,
  })
}

function createMemoryStorage(): Storage {
  const values = new Map<string, string>()
  return {
    get length() {
      return values.size
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => values.delete(key),
    setItem: (key, value) => values.set(key, String(value)),
  }
}

function testStorage(): Storage {
  if (!window.localStorage) {
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: createMemoryStorage(),
    })
  }
  return window.localStorage
}

function setDesktopAPI(api: {
  isDesktop?: boolean
  getCommunityAuthTokens?: () => Promise<{ accessToken?: string; refreshToken?: string }>
  syncCommunityAuthToken?: (
    accessToken?: string | null,
    refreshToken?: string | null,
    reason?: string,
  ) => void
}) {
  Object.defineProperty(window, 'desktopAPI', {
    configurable: true,
    value: { isDesktop: true, ...api },
  })
  return api
}

describe('auth session', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    testStorage().clear()
    setDesktopAPI({})
    queryClient.clear()
    clearAuthenticatedSession()
    vi.mocked(disconnectSocket).mockClear()
    useAuthStore.setState({ user: null, accessToken: null, isAuthenticated: false })
  })

  it('revokes only the active device on explicit sign-out and retains the account on failure', async () => {
    const current = crypto.randomUUID()
    const devices = [
      { id: crypto.randomUUID(), current: false },
      { id: current, current: true },
    ]
    useAuthStore.setState({ user, accessToken: 'device-token', isAuthenticated: true })
    testStorage().setItem('accessToken', 'device-token')
    const request = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(devices))
      .mockResolvedValueOnce(jsonResponse({}, { status: 503 }))
      .mockResolvedValueOnce(jsonResponse(devices))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
    vi.stubGlobal('fetch', request)
    await expect(signOutAccount()).rejects.toThrow()
    expect(useAuthStore.getState().isAuthenticated).toBe(true)
    await signOutAccount()
    expect(
      request.mock.calls.map(([url, init]) => [
        new URL(url, 'https://test.local').pathname,
        init.method ?? 'GET',
      ]),
    ).toEqual([
      ['/api/auth/sessions', 'GET'],
      ['/api/auth/sessions/' + current, 'DELETE'],
      ['/api/auth/sessions', 'GET'],
      ['/api/auth/sessions/' + current, 'DELETE'],
    ])
    expect(useAuthStore.getState().isAuthenticated).toBe(false)
  })

  it('restores and revokes the shared Ninoid session without storing a second credential', async () => {
    vi.stubEnv('VITE_SHADOW_ACCOUNT', 'true')
    testStorage().setItem('accessToken', 'stale-token')
    testStorage().setItem('refreshToken', 'stale-refresh')
    try {
      const request = vi
        .fn()
        .mockResolvedValueOnce(jsonResponse(user))
        .mockResolvedValueOnce(jsonResponse({}, { status: 503 }))
        .mockResolvedValueOnce(jsonResponse({ success: true }))
      vi.stubGlobal('fetch', request)
      await expect(ensureAuthenticatedSession()).resolves.toMatchObject(user)
      expect(useAuthStore.getState()).toMatchObject({
        user,
        accessToken: null,
        isAuthenticated: true,
      })
      expect(testStorage().getItem('accessToken')).toBeNull()
      expect(testStorage().getItem('refreshToken')).toBeNull()
      await expect(signOutAccount()).rejects.toThrow()
      expect(useAuthStore.getState().isAuthenticated).toBe(true)
      await signOutAccount()
      expect(request).toHaveBeenLastCalledWith(
        '/api/auth/sign-out',
        expect.objectContaining({ method: 'POST', credentials: 'same-origin' }),
      )
      expect(useAuthStore.getState().isAuthenticated).toBe(false)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('clears the in-memory auth state when the stored token cannot be refreshed', async () => {
    testStorage().setItem('accessToken', 'expired-access')
    useAuthStore.setState({
      user,
      accessToken: 'expired-access',
      isAuthenticated: true,
    })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ ok: false }, { status: 401 })))

    await expect(ensureAuthenticatedSession()).resolves.toBeNull()

    expect(testStorage().getItem('accessToken')).toBeNull()
    expect(useAuthStore.getState().isAuthenticated).toBe(false)
    expect(useAuthStore.getState().user).toBeNull()
    expect(disconnectSocket).toHaveBeenCalled()
  })

  it('keeps stored tokens when session validation is temporarily unavailable', async () => {
    testStorage().setItem('accessToken', 'stored-access')
    testStorage().setItem('refreshToken', 'stored-refresh')
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')))

    await expect(ensureAuthenticatedSession()).rejects.toBeInstanceOf(AuthSessionUnavailableError)

    expect(testStorage().getItem('accessToken')).toBe('stored-access')
    expect(testStorage().getItem('refreshToken')).toBe('stored-refresh')
    expect(useAuthStore.getState().isAuthenticated).toBe(false)
    expect(disconnectSocket).not.toHaveBeenCalled()
  })

  it('keeps stored tokens when refresh is temporarily unavailable', async () => {
    testStorage().setItem('accessToken', 'expired-access')
    testStorage().setItem('refreshToken', 'valid-refresh')
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ ok: false, code: 'ACCESS_TOKEN_INVALID' }, { status: 401 }),
      )
      .mockResolvedValueOnce(jsonResponse({ ok: false }, { status: 503 }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(ensureAuthenticatedSession()).rejects.toBeInstanceOf(AuthSessionUnavailableError)

    expect(testStorage().getItem('accessToken')).toBe('expired-access')
    expect(testStorage().getItem('refreshToken')).toBe('valid-refresh')
    expect(disconnectSocket).not.toHaveBeenCalled()
  })

  it('hydrates a missing renderer token from the desktop authority before validation', async () => {
    setDesktopAPI({
      getCommunityAuthTokens: vi
        .fn()
        .mockResolvedValue({ accessToken: 'desktop-access', refreshToken: 'desktop-refresh' }),
      syncCommunityAuthToken: vi.fn(),
    })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(user)))

    await expect(ensureAuthenticatedSession()).resolves.toEqual(user)

    expect(testStorage().getItem('accessToken')).toBe('desktop-access')
    expect(testStorage().getItem('refreshToken')).toBe('desktop-refresh')
    expect(useAuthStore.getState()).toMatchObject({
      user,
      accessToken: 'desktop-access',
      isAuthenticated: true,
    })
  })

  it('reuses a validated user for repeated route guards', async () => {
    testStorage().setItem('accessToken', 'valid-access')
    testStorage().setItem('refreshToken', 'valid-refresh')
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(user))
    vi.stubGlobal('fetch', fetchMock)

    await expect(ensureAuthenticatedSession()).resolves.toEqual(user)
    await expect(ensureAuthenticatedSession()).resolves.toEqual(user)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(useAuthStore.getState()).toMatchObject({
      user,
      accessToken: 'valid-access',
      isAuthenticated: true,
    })
  })

  it('waits for delayed desktop auth before reporting an empty session', async () => {
    setDesktopAPI({
      getCommunityAuthTokens: vi
        .fn()
        .mockResolvedValueOnce({ accessToken: '', refreshToken: '' })
        .mockResolvedValueOnce({ accessToken: '', refreshToken: '' })
        .mockResolvedValueOnce({ accessToken: 'desktop-access', refreshToken: 'desktop-refresh' }),
      syncCommunityAuthToken: vi.fn(),
    })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(user)))

    await expect(ensureAuthenticatedSession()).resolves.toEqual(user)

    expect(testStorage().getItem('accessToken')).toBe('desktop-access')
    expect(useAuthStore.getState().isAuthenticated).toBe(true)
  })

  it('does not report logout to desktop when startup has no renderer token', async () => {
    const desktopAPI = setDesktopAPI({
      getCommunityAuthTokens: vi.fn().mockResolvedValue({ accessToken: '', refreshToken: '' }),
      syncCommunityAuthToken: vi.fn(),
    })

    await expect(ensureAuthenticatedSession()).resolves.toBeNull()

    expect(desktopAPI.syncCommunityAuthToken).not.toHaveBeenCalled()
    expect(useAuthStore.getState().isAuthenticated).toBe(false)
  })

  it('does not clear a login that appears while startup validation is pending', async () => {
    let resolveDesktopTokens!: (tokens: { accessToken?: string; refreshToken?: string }) => void
    setDesktopAPI({
      getCommunityAuthTokens: vi.fn(() => {
        return new Promise<{ accessToken?: string; refreshToken?: string }>((resolve) => {
          resolveDesktopTokens = resolve
        })
      }),
      syncCommunityAuthToken: vi.fn(),
    })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(user)))

    const validation = ensureAuthenticatedSession()
    applyAuthenticatedSession({
      user,
      accessToken: 'login-access',
      refreshToken: 'login-refresh',
    })
    resolveDesktopTokens({ accessToken: 'stale', refreshToken: 'stale-r' })

    await expect(validation).resolves.toEqual(user)
    expect(testStorage().getItem('accessToken')).toBe('login-access')
    expect(testStorage().getItem('refreshToken')).toBe('login-refresh')
    expect(useAuthStore.getState()).toMatchObject({
      user,
      accessToken: 'login-access',
      isAuthenticated: true,
    })
  })

  it('refreshes an expired access token before marking the user authenticated', async () => {
    testStorage().setItem('accessToken', 'expired-access')
    testStorage().setItem('refreshToken', 'valid-refresh')
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ ok: false }, { status: 401 }))
      .mockResolvedValueOnce(
        jsonResponse({ accessToken: 'new-access', refreshToken: 'new-refresh' }),
      )
      .mockResolvedValueOnce(jsonResponse(user))
    vi.stubGlobal('fetch', fetchMock)

    await expect(ensureAuthenticatedSession()).resolves.toEqual(user)

    expect(testStorage().getItem('accessToken')).toBe('new-access')
    expect(testStorage().getItem('refreshToken')).toBe('new-refresh')
    expect(useAuthStore.getState()).toMatchObject({
      user,
      accessToken: 'new-access',
      isAuthenticated: true,
    })
  })

  it('refreshes from a desktop refresh token when the renderer has no access token', async () => {
    setDesktopAPI({
      getCommunityAuthTokens: vi
        .fn()
        .mockResolvedValue({ accessToken: '', refreshToken: 'desktop-refresh' }),
      syncCommunityAuthToken: vi.fn(),
    })
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ accessToken: 'new-access', refreshToken: 'new-refresh' }),
      )
      .mockResolvedValueOnce(jsonResponse(user))
    vi.stubGlobal('fetch', fetchMock)

    await expect(ensureAuthenticatedSession()).resolves.toEqual(user)

    expect(testStorage().getItem('accessToken')).toBe('new-access')
    expect(testStorage().getItem('refreshToken')).toBe('new-refresh')
    expect(useAuthStore.getState()).toMatchObject({
      user,
      accessToken: 'new-access',
      isAuthenticated: true,
    })
  })

  it('shares a single rotation between validation, simultaneous requests and a late 401', async () => {
    testStorage().setItem('accessToken', 'expired')
    testStorage().setItem('refreshToken', 'valid')
    const refresh = deferredResponse()
    const late = deferredResponse()
    const rejected = () => jsonResponse({}, { status: 401 })
    const request = vi.fn((url: string, init: RequestInit) => {
      const route = new URL(url, 'https://test.local').pathname
      if (route === '/api/auth/refresh') return refresh.promise
      if (new Headers(init.headers).get('Authorization') === 'Bearer expired') {
        return route === '/api/late' ? late.promise : rejected()
      }
      expect(new Headers(init.headers).get('Authorization')).toBe('Bearer rotated')
      return jsonResponse(route === '/api/auth/me' ? user : { ok: true })
    })
    vi.stubGlobal('fetch', request)
    const validation = ensureAuthenticatedSession()
    const commands = [fetchApi('/api/a'), fetchApi('/api/b'), fetchApi('/api/late')]
    await vi.waitFor(() => expect(request.mock.calls.length).toBeGreaterThanOrEqual(5))
    refresh.resolve(jsonResponse({ accessToken: 'rotated', refreshToken: 'rotated-refresh' }))
    await expect(validation).resolves.toEqual(user)
    late.resolve(rejected())
    await expect(Promise.all(commands)).resolves.toEqual([{ ok: true }, { ok: true }, { ok: true }])
    expect(request.mock.calls.filter(([url]) => url.endsWith('/auth/refresh'))).toHaveLength(1)
    expect(useAuthStore.getState().accessToken).toBe('rotated')
  })

  it.each([
    'late request',
    'late rotation',
    'late revocation',
  ])('isolates a %s from a new account', async (step) => {
    applyAuthenticatedSession({ user, accessToken: 'first', refreshToken: 'first-r' })
    const response = deferredResponse()
    const expired = () => jsonResponse({ code: 'ACCESS_TOKEN_INVALID' }, { status: 401 })
    const request = vi.fn()
    if (step !== 'late request') request.mockResolvedValueOnce(expired())
    request.mockReturnValueOnce(response.promise)
    vi.stubGlobal('fetch', request)
    const purchase = fetchApi('/api/orders', { method: 'POST', body: '{}' })
    const expected = step === 'late request' ? 1 : 2
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(expected))
    const second = { ...user, id: 'second' }
    applyAuthenticatedSession({ user: second, accessToken: 'second', refreshToken: 'second-r' })
    response.resolve(
      step === 'late rotation'
        ? jsonResponse({ accessToken: 'first-new', refreshToken: 'first-new-r' })
        : expired(),
    )
    await expect(purchase).rejects.toMatchObject({ code: 'SESSION_CHANGED' })
    expect(request).toHaveBeenCalledTimes(expected)
    expect(testStorage().getItem('accessToken')).toBe('second')
    expect(testStorage().getItem('refreshToken')).toBe('second-r')
    expect(useAuthStore.getState().user).toEqual(second)
  })

  it.each([
    200, 401,
  ])('discards delayed /me responses (%i) after another session starts validating', async (status) => {
    const response = deferredResponse()
    const second = { ...user, id: 'second' }
    testStorage().setItem('accessToken', 'first')
    const request = vi
      .fn()
      .mockReturnValueOnce(response.promise)
      .mockResolvedValueOnce(jsonResponse(second))
    vi.stubGlobal('fetch', request)
    const validatingFirst = ensureAuthenticatedSession()
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1))
    testStorage().setItem('accessToken', 'second')
    await expect(ensureAuthenticatedSession()).resolves.toEqual(second)
    response.resolve(jsonResponse(user, { status }))
    await expect(validatingFirst).resolves.toEqual(second)
    expect(useAuthStore.getState().user).toEqual(second)
    expect(testStorage().getItem('accessToken')).toBe('second')
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('does not pair credentials from different web and desktop logins', async () => {
    testStorage().setItem('accessToken', 'first')
    setDesktopAPI({
      getCommunityAuthTokens: vi
        .fn()
        .mockResolvedValue({ accessToken: 'second', refreshToken: 'second-r' }),
    })
    const request = vi.fn().mockResolvedValueOnce(jsonResponse({}, { status: 401 }))
    vi.stubGlobal('fetch', request)
    await expect(fetchApi('/api/orders', { method: 'POST' })).rejects.toMatchObject({ status: 401 })
    expect(request).toHaveBeenCalledTimes(1)
    expect(testStorage().getItem('refreshToken')).toBeNull()
  })

  it('uses only the shared cookie authority even when stale tokens are present', async () => {
    vi.stubEnv('VITE_SHADOW_ACCOUNT', 'true')
    try {
      testStorage().setItem('accessToken', 'first')
      testStorage().setItem('refreshToken', 'first-r')
      const request = vi.fn().mockResolvedValueOnce(jsonResponse({}, { status: 401 }))
      vi.stubGlobal('fetch', request)
      await expect(fetchApi('/api/orders')).rejects.toMatchObject({ status: 401 })
      expect(request).toHaveBeenCalledTimes(1)
      expect(request.mock.calls[0]?.[1]?.headers).not.toHaveProperty('Authorization')
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('blocks writes when another tab replaces the account before the request starts', async () => {
    applyAuthenticatedSession({ user, accessToken: 'first', refreshToken: 'first-r' })
    testStorage().setItem('accessToken', 'second')
    testStorage().setItem('refreshToken', 'second-r')
    const request = vi.fn().mockImplementation(async () => jsonResponse({ ...user, id: 'second' }))
    vi.stubGlobal('fetch', request)
    await expect(fetchApi('/api/orders', { method: 'POST' })).rejects.toMatchObject({
      code: 'SESSION_CHANGED',
    })
    expect(request).not.toHaveBeenCalled()
    await expect(ensureAuthenticatedSession()).resolves.toMatchObject({ id: 'second' })
    await expect(fetchApi('/api/orders', { method: 'POST' })).resolves.toBeTruthy()
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('clears all auth state on explicit session clear', () => {
    testStorage().setItem('accessToken', 'access')
    testStorage().setItem('refreshToken', 'refresh')
    useAuthStore.setState({ user, accessToken: 'access', isAuthenticated: true })

    clearAuthenticatedSession()

    expect(testStorage().getItem('accessToken')).toBeNull()
    expect(testStorage().getItem('refreshToken')).toBeNull()
    expect(useAuthStore.getState().isAuthenticated).toBe(false)
    expect(disconnectSocket).toHaveBeenCalled()
  })

  it('applies desktop-pushed token rotations to the web session', async () => {
    installDesktopCommunityAuthStateListener()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(user)))

    window.dispatchEvent(
      new CustomEvent(DESKTOP_COMMUNITY_AUTH_UPDATED_EVENT, {
        detail: {
          accessToken: 'desktop-access',
          refreshToken: 'desktop-refresh',
          authenticated: true,
          reason: 'refresh',
        },
      }),
    )

    await vi.waitFor(() => {
      expect(useAuthStore.getState().isAuthenticated).toBe(true)
    })
    expect(testStorage().getItem('accessToken')).toBe('desktop-access')
    expect(testStorage().getItem('refreshToken')).toBe('desktop-refresh')
    expect(useAuthStore.getState()).toMatchObject({
      user,
      accessToken: 'desktop-access',
      isAuthenticated: true,
    })
  })

  it('does not revalidate an already current desktop auth echo', () => {
    installDesktopCommunityAuthStateListener()
    testStorage().setItem('accessToken', 'desktop-access')
    testStorage().setItem('refreshToken', 'desktop-refresh')
    useAuthStore.setState({
      user,
      accessToken: 'desktop-access',
      isAuthenticated: true,
    })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    window.dispatchEvent(
      new CustomEvent(DESKTOP_COMMUNITY_AUTH_UPDATED_EVENT, {
        detail: {
          accessToken: 'desktop-access',
          refreshToken: 'desktop-refresh',
          authenticated: true,
          reason: 'sync',
        },
      }),
    )

    expect(fetchMock).not.toHaveBeenCalled()
    expect(useAuthStore.getState()).toMatchObject({
      user,
      accessToken: 'desktop-access',
      isAuthenticated: true,
    })
  })

  it('clears web auth immediately when desktop reports revocation', () => {
    installDesktopCommunityAuthStateListener()
    window.history.replaceState({}, '', '/app/login')
    testStorage().setItem('accessToken', 'revoked-access')
    testStorage().setItem('refreshToken', 'revoked-refresh')
    useAuthStore.setState({
      user,
      accessToken: 'revoked-access',
      isAuthenticated: true,
    })

    window.dispatchEvent(
      new CustomEvent(DESKTOP_COMMUNITY_AUTH_UPDATED_EVENT, {
        detail: {
          accessToken: '',
          refreshToken: '',
          authenticated: false,
          reason: 'revoked',
        },
      }),
    )

    expect(testStorage().getItem('accessToken')).toBeNull()
    expect(testStorage().getItem('refreshToken')).toBeNull()
    expect(useAuthStore.getState()).toMatchObject({
      user: null,
      accessToken: null,
      isAuthenticated: false,
    })
    expect(disconnectSocket).toHaveBeenCalled()
  })

  it('ignores passive empty desktop auth snapshots', () => {
    installDesktopCommunityAuthStateListener()
    testStorage().setItem('accessToken', 'access')
    testStorage().setItem('refreshToken', 'refresh')
    useAuthStore.setState({ user, accessToken: 'access', isAuthenticated: true })

    window.dispatchEvent(
      new CustomEvent(DESKTOP_COMMUNITY_AUTH_UPDATED_EVENT, {
        detail: {
          accessToken: '',
          refreshToken: '',
          authenticated: false,
          reason: 'startup',
        },
      }),
    )

    expect(testStorage().getItem('accessToken')).toBe('access')
    expect(testStorage().getItem('refreshToken')).toBe('refresh')
    expect(useAuthStore.getState()).toMatchObject({
      user,
      accessToken: 'access',
      isAuthenticated: true,
    })
    expect(disconnectSocket).not.toHaveBeenCalled()
  })
})
