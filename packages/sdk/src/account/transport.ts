import { requestErrorCode, ShadowRequestError } from '../request-error'
import { BusinessClient } from '../business'
import { CloudOperations } from '../cloud-operations'
export class ShadowPlatformError extends ShadowRequestError {
  constructor(
    status: number,
    code: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(status, code, 'Platform request failed (' + status + '): ' + code)
  }
}
export const part = (v: string) => {
  if (!v || v === '.' || v === '..' || /[\u0000-\u001f/\\?#%]/u.test(v))
    throw TypeError('Invalid route segment')
  return encodeURIComponent(v)
}
export const base = '/api/v1/'
export const search = (params: URLSearchParams) => (params.size ? '?' + params : '')
export class AccountTransport extends CloudOperations {
  readonly origin: string
  private readonly send: typeof fetch
  readonly business = new BusinessClient(
    (path, method, body, signal) =>
      typeof FormData !== 'undefined' && body instanceof FormData
        ? this.request(path, { method, body, signal })
        : this.api(path, method, body, signal),
    (path, signal) => this.requestRaw(path, { signal }),
  )
  constructor(
    origin = globalThis.location?.origin,
    send: typeof fetch = globalThis.fetch.bind(globalThis),
  ) {
    super()
    const url = new URL(origin)
    if (
      url.origin !== origin ||
      (url.protocol !== 'https:' &&
        !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    )
      throw TypeError('Expected an exact HTTPS origin or loopback')
    if (globalThis.location?.origin && globalThis.location.origin !== url.origin)
      throw TypeError('First-party origin required')
    this.origin = url.origin
    this.send = send
  }
  protected override cloudPart = part

  protected api<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
    return this.request<T>(path, {
      method,
      signal,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  }

  protected async requestRaw(path: string, init: RequestInit = {}): Promise<Response> {
    const response = await this.send(this.origin + path, {
      ...init,
      method: init.method ?? 'GET',
      credentials: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
      headers: {
        Origin: this.origin,
        ...(typeof init.body === 'string' ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
    })
    if (!response.ok) {
      const payload = await response.json().catch(() => null)
      const retry = response.headers.get('Retry-After')
      const seconds = retry && /^\d{1,9}$/.test(retry) ? Number(retry) : undefined
      throw new ShadowPlatformError(response.status, requestErrorCode(payload), seconds)
    }
    return response
  }
  protected async request<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await this.requestRaw(path, init)
    if (response.status === 204) return undefined as T
    return response.json() as Promise<T>
  }
}
