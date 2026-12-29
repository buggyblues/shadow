import { requestErrorCode, ShadowRequestError } from '../request-error'
import { CloudOperations } from '../cloud-operations'

/**
 * Strip HTML tags from error response body for readable error messages.
 * If the body looks like HTML (e.g. nginx 502 page), extract the title or return a short summary.
 */
export function sanitizeErrorBody(body: string): string {
  if (!body) return '(empty response)'
  // If it's not HTML, return as-is (truncated)
  if (!/<[^>]+>/.test(body)) return body.slice(0, 500)
  // Try to extract <title> content
  const titleMatch = /<title>([^<]+)<\/title>/i.exec(body)
  if (titleMatch?.[1]) return titleMatch[1].trim()
  // Strip all tags and collapse whitespace
  const text = body
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return text.slice(0, 200) || '(HTML error page)'
}

export class RestTransport extends CloudOperations {
  protected baseUrl: string

  constructor(
    baseUrl: string,
    protected token: string,
  ) {
    super()
    // Normalize: strip trailing /api or /api/ to prevent doubled paths
    this.baseUrl = baseUrl.replace(/\/api\/?$/, '')
  }

  spaceAppEventStreamUrl(eventStreamPath: string): string {
    return new URL(eventStreamPath, `${this.baseUrl}/`).toString()
  }

  protected isShadowPrivateMediaUrl(value: string): boolean {
    if (value.startsWith('/shadow/uploads/') || value.startsWith('/api/media/signed/')) {
      return true
    }
    if (!/^https?:\/\//.test(value)) return false

    try {
      const url = new URL(value)
      const base = new URL(this.baseUrl)
      return (
        url.origin === base.origin &&
        (url.pathname.startsWith('/shadow/uploads/') ||
          url.pathname.startsWith('/api/media/signed/'))
      )
    } catch {
      return false
    }
  }

  protected async request<T>(path: string, init?: RequestInit): Promise<T> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 60_000)
    const isFormData = init?.body instanceof FormData
    try {
      const res = await this.requestRaw(path, {
        ...init,
        signal: init?.signal ?? controller.signal,
        headers: {
          ...(!isFormData ? { 'Content-Type': 'application/json' } : {}),
          ...init?.headers,
        },
      })
      if (res.status === 204 || res.status === 205) return undefined as T
      const payload = (await res.json()) as unknown
      if (
        payload &&
        typeof payload === 'object' &&
        !Array.isArray(payload) &&
        'ok' in payload &&
        !('success' in payload)
      ) {
        return {
          ...(payload as Record<string, unknown>),
          success: Boolean((payload as { ok?: unknown }).ok),
        } as T
      }
      return payload as T
    } finally {
      clearTimeout(timeout)
    }
  }

  protected async requestRaw(path: string, init?: RequestInit): Promise<Response> {
    const url = `${this.baseUrl}${path}`
    const res = await fetch(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...init?.headers,
      },
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      const message = sanitizeErrorBody(body)
      let payload: unknown
      try {
        payload = JSON.parse(body)
      } catch {
        // Proxies may return plain text or HTML instead of an application error.
      }
      throw new ShadowRequestError(
        res.status,
        requestErrorCode(payload),
        `Shadow API ${init?.method ?? 'GET'} ${path} failed (${res.status}): ${message}`,
      )
    }
    return res
  }
}
