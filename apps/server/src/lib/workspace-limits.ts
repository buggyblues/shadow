import { z } from 'zod'

export const MiB = 1024 * 1024
export const maxTransfer = 256 * MiB
export const maxPaths = 1024
export const workspacePath = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => {
    const parts = value.split('/')
    return (
      parts.length <= 32 &&
      parts.every(
        (p) =>
          /^(?!.*[. ]$)[\p{L}\p{N}_.@][\p{L}\p{N}\p{M}_. @()+,-]*$/u.test(p) &&
          Buffer.byteLength(p) <= 255,
      )
    )
  })
export function validTree(entries: { name: string }[]) {
  const names = new Set(entries.map((e) => e.name))
  if (names.size !== entries.length || names.size > maxPaths) return false
  for (const path of names) {
    if (!workspacePath.safeParse(path).success) return false
    const parts = path.split('/')
    while (parts.length > 1) {
      parts.pop()
      if (names.has(parts.join('/'))) return false
    }
  }
  return true
}
export function quotaBytes() {
  return z.coerce
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER)
    .parse(process.env.SHADOW_WORKSPACE_QUOTA_BYTES ?? 1024 * MiB)
}
