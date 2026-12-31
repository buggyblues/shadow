import { extname } from 'node:path'
import { z } from 'zod'
import { appEntry } from './application-contract'
import { revision } from './sandbox-contract'
import { MiB, validTree, workspacePath } from './workspace-limits'

export const maxStaticFile = 8 * MiB
export const maxStaticBytes = 16 * MiB
export const maxStaticFiles = 128
export class HostedAppError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 503,
    readonly code: string,
  ) {
    super(code)
  }
}
export function tooLarge(): never {
  throw new HostedAppError(413, 'INPUT_TOO_LARGE')
}
export function invalidFile(): never {
  throw new HostedAppError(400, 'INVALID_FILE')
}

const kind = z.enum(['game', 'app'])
const safeText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .refine((s) => !s.includes('\0') && Buffer.from(s).toString() === s)
const size = z.number().int().min(160).max(4096)
const entry = workspacePath.optional()
export const hostedAppInput = z
  .object({
    title: safeText(100).refine((s) => s.length > 0),
    description: safeText(500).default(''),
    kind,
    width: size.default(960),
    height: size.default(540),
    source: z.discriminatedUnion('type', [
      z.object({ type: z.literal('html'), html: z.string().min(1) }).strict(),
      z.object({ type: z.literal('zip'), base64: z.string().min(1), entry }).strict(),
      z
        .object({
          type: z.literal('workspace'),
          workspaceId: z.string().uuid(),
          revision,
          path: workspacePath,
          entry,
        })
        .strict(),
    ]),
  })
  .strict()
export type HostedAppInput = z.infer<typeof hostedAppInput>
export const hostedAppQuery = z
  .object({
    kind: kind.optional(),
    visibility: z.enum(['private', 'community']).optional(),
    after: z.string().uuid().optional(),
    limit: z
      .string()
      .regex(/^(?:[1-9][0-9]?|100)$/)
      .default('30')
      .transform(Number),
  })
  .strict()

const allowed = new Set([
  'html',
  'htm',
  'js',
  'mjs',
  'css',
  'json',
  'png',
  'webp',
  'gif',
  'jpg',
  'jpeg',
  'avif',
  'svg',
  'ico',
  'woff',
  'woff2',
  'ttf',
  'otf',
  'mp3',
  'ogg',
  'm4a',
  'wav',
  'mp4',
  'webm',
  'glb',
])
export function staticPath(name: string) {
  if (
    !workspacePath.safeParse(name).success ||
    name
      .split('/')
      .some(
        (part) =>
          part.startsWith('.') ||
          /^(?:node_modules|__MACOSX|package(?:-lock)?\.json|(?:credentials?|secrets?|passwords?|private[-_]?key|service[-_]?account|config|tokens?|auth)(?:[._-].*)?)$/i.test(
            part,
          ),
      )
  )
    invalidFile()
  if (!allowed.has(extname(name).slice(1).toLowerCase())) invalidFile()
}

export type StaticFile = { name: string; bytes: number }
export function selectStaticEntry(files: StaticFile[], requested?: string) {
  if (files.length > maxStaticFiles) tooLarge()
  if (!validTree(files)) invalidFile()
  let total = 0
  for (const file of files) {
    staticPath(file.name)
    if (file.bytes > maxStaticFile || (total += file.bytes) > maxStaticBytes) tooLarge()
  }
  // Never infer server.js, a package build, or another non-HTML entry.
  const pages = files.filter((f) => /\.html?$/i.test(f.name))
  const name =
    appEntry(pages, requested ?? 'auto') ??
    (!requested && pages.length === 1 ? pages[0]!.name : undefined)
  if (!name || !pages.some((p) => p.name === name && p.bytes > 0))
    throw new HostedAppError(400, 'MISSING_ENTRY')
  return name
}
