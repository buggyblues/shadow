import { useAuthStore } from '../stores/auth.store'
import { fetchApi } from './api'

// Group double clicks in this tab. Only an opaque digest and a random command
// key go into session storage, never an address, credential or purchase payload.
const pending = new Map<string, Promise<unknown>>()
const volatileKeys = new Map<string, string>()

async function receiptName(identity: string) {
  if (!globalThis.crypto?.subtle) return null
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity))
  return (
    'pending-command:' +
    Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('')
  )
}

async function attempt<T>(
  identity: string,
  account: string,
  path: string,
  body: object,
  method: string,
) {
  const receipt = await receiptName(identity)
  let key = volatileKeys.get(identity)
  if (receipt && !key) {
    try {
      key = sessionStorage.getItem(receipt) ?? undefined
    } catch {
      /* Restricted storage */
    }
  }
  if (useAuthStore.getState().user?.id !== account) throw Error('USER_SESSION_REQUIRED')
  if (!key) {
    key = crypto.randomUUID()
    try {
      if (receipt) sessionStorage.setItem(receipt, key)
      else volatileKeys.set(identity, key)
    } catch {
      volatileKeys.set(identity, key)
    }
  }
  const result = await fetchApi<T>(path, {
    method,
    body: JSON.stringify({ ...body, idempotencyKey: key }),
  })
  // No acknowledgement means a retry must reuse the same server command.
  volatileKeys.delete(identity)
  if (receipt) {
    try {
      sessionStorage.removeItem(receipt)
    } catch {
      /* A retained key fails closed on replay. */
    }
  }
  return result
}

export function commerceCommand<T>(
  path: string,
  input: object,
  method: 'POST' | 'PUT' = 'POST',
): Promise<T> {
  const account = useAuthStore.getState().user?.id
  if (!account) return Promise.reject(Error('USER_SESSION_REQUIRED'))
  const body = JSON.parse(JSON.stringify(input))
  const identity = JSON.stringify([account, method, path, body], (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]),
        )
      : value,
  )
  const active = pending.get(identity)
  if (active) return active as Promise<T>
  const request = attempt<T>(identity, account, path, body, method).finally(() =>
    pending.delete(identity),
  )
  pending.set(identity, request)
  return request
}
