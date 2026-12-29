import type { z } from 'zod'

// One shape for first and subsequent pages. Reject ambiguous or unbounded requests.
export function resourcePage<T>(
  query: Record<string, string[]>,
  cursor: z.ZodType<T, z.ZodTypeDef, unknown>,
) {
  for (const [key, values] of Object.entries(query)) {
    if (!['cursor', 'limit'].includes(key) || values.length !== 1) return
  }
  const size = query.limit?.[0] ?? '30'
  if (!/^(?:[1-9]\d?|100)$/.test(size)) return
  const position = cursor.optional().safeParse(query.cursor?.[0])
  if (!position.success) return
  return { limit: Number(size), cursor: position.data }
}
