import { fetchApi } from './api'
type Filter = Record<string, string | number | null | undefined>
export function queryPath(path: string, filter: Filter) {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(filter)) {
    if (value !== undefined && value !== null && value !== '') query.set(key, String(value))
  }
  return query.size ? path + '?' + query.toString() : path
}

// Collections with no paging controls must follow the server continuation.
// Fail on an old response shape or a non-advancing page instead of losing data.
export async function allItems<T>(
  path: string,
  filters: Filter = {},
  signal?: AbortSignal,
): Promise<T[]> {
  const items: T[] = []
  for (let offset = 0; ; ) {
    const page = await fetchApi<{ items: T[]; nextOffset: number | null }>(
      queryPath(path, { ...filters, limit: 100, offset }),
      signal ? { signal } : undefined,
    )
    if (!Array.isArray(page?.items) || page.items.length > 100) throw Error('INVALID_PAGE')
    items.push(...page.items)
    const next = page.nextOffset
    if (next === null) return items
    if (!Number.isSafeInteger(next) || next !== offset + page.items.length || next <= offset)
      throw Error('INVALID_PAGE')
    offset = next
  }
}
