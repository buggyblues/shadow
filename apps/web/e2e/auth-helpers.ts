import type { Page } from '@playwright/test'

export type E2EUserCredentials = {
  email: string
  password: string
  accessToken?: string
  refreshToken?: string
}

type AuthSession = {
  accessToken: string
  refreshToken: string
}

export async function apiPasswordLogin(
  origin: string,
  user: E2EUserCredentials,
): Promise<AuthSession> {
  const res = await fetch(`${origin}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: user.email, password: user.password }),
  })
  const text = await res.text()
  if (!res.ok) {
    throw new Error(`E2E login failed (${res.status})`)
  }
  return JSON.parse(text) as AuthSession
}

export async function loginWithStoredTokens(
  page: Page,
  origin: string,
  user: E2EUserCredentials,
  redirect = '/app/discover',
) {
  const session =
    user.accessToken && user.refreshToken
      ? { accessToken: user.accessToken, refreshToken: user.refreshToken }
      : await apiPasswordLogin(origin, user)

  await page.addInitScript(
    ({ auth, site }: { auth: AuthSession; site: string }) => {
      if (location.origin !== site || window.top !== window) return
      localStorage.setItem('accessToken', auth.accessToken)
      localStorage.setItem('refreshToken', auth.refreshToken)
    },
    {
      auth: session,
      site: new URL(process.env.PLAYWRIGHT_WEB_BASE_URL || process.env.E2E_APP_BASE_URL || origin)
        .origin,
    },
  )

  await page.goto(redirect)
  await page.waitForFunction(() => Boolean(localStorage.getItem('accessToken')))
  await page.waitForURL((url) => url.pathname.startsWith('/app/') && url.pathname !== '/app/login')
}

export async function apiRequest<T = unknown>(
  origin: string,
  path: string,
  opts: { method?: string; token: string; body?: unknown },
): Promise<T> {
  const url = new URL(path, origin)
  if (url.origin !== new URL(origin).origin || !url.pathname.startsWith('/api/'))
    throw Error('Invalid test API origin')
  const res = await fetch(url, {
    method: opts.method ?? 'GET',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + opts.token },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  })
  if (!res.ok) throw Error(`API ${opts.method ?? 'GET'} ${url.pathname} failed (${res.status})`)
  return res.json() as Promise<T>
}
