import { z } from 'zod'
import { appGeneration } from './application-contract'
import { type AppEnvironment, patchEnv } from './application-env'
import { workspacePath } from './workspace-limits'

export const appId = z.string().uuid().toLowerCase()
export const appAccess = z.discriminatedUnion('scope', [
  z.object({ scope: z.literal('private') }).strict(),
  z
    .object({
      scope: z.literal('project'),
      projectId: z
        .string()
        .min(1)
        .max(128)
        .regex(/^[A-Za-z0-9_.-]+$/),
    })
    .strict(),
  z.object({ scope: z.literal('public'), confirmPublic: z.literal(true) }).strict(),
])
const sourceFile = workspacePath.refine(
  (path) =>
    Buffer.byteLength(path) <= 192 &&
    path.split('/').length <= 24 &&
    !path
      .split('/')
      .some(
        (p) =>
          p.startsWith('.') ||
          /^(?:id_(?:rsa|ed25519)|credentials|auth[.]json|.*[.](?:key|pem|pfx|p12|env))$/i.test(p),
      ),
)
const files = {
  revision: z.number().int().positive().max(2147483647),
  entry: sourceFile.refine((path) => /\.(?:js|cjs|mjs|html|py)$/.test(path)),
  include: z.array(sourceFile).max(95).default([]),
  env: patchEnv.optional(),
}
export const createComputerApp = z
  .object({
    requestId: appId,
    name: z
      .string()
      .trim()
      .min(1)
      .max(50)
      .refine((s) => !/[\p{Cc}\p{Cf}]/u.test(s))
      .transform((s) => s.normalize('NFC')),
    access: appAccess.default({ scope: 'private' }),
    ...files,
  })
  .strict()
const fence = { requestId: appId, generation: appGeneration }
export const changeComputerApp = z.discriminatedUnion('action', [
  z.object({ ...fence, action: z.literal('publish'), ...files }).strict(),
  z.object({ ...fence, action: z.literal('configure'), env: patchEnv }).strict(),
  z.object({ ...fence, action: z.literal('rollback'), target: appGeneration }).strict(),
  z.object({ ...fence, action: z.literal('access'), access: appAccess }).strict(),
  z.object({ ...fence, action: z.literal('stop'), confirm: appId }).strict(),
  z.object({ ...fence, action: z.literal('start') }).strict(),
  z.object({ ...fence, action: z.literal('delete'), confirm: appId }).strict(),
  z.object({ ...fence, action: z.literal('bind'), domain: z.string().min(3).max(253) }).strict(),
  z.object({ ...fence, action: z.literal('verify'), domain: z.string().min(3).max(253) }).strict(),
  z.object({ ...fence, action: z.literal('unbind'), domain: z.string().min(3).max(253) }).strict(),
])
export const appQuery = z
  .object({
    computerId: appId.optional(),
    q: z.string().trim().max(150).default(''),
    state: z.enum(['all', 'online', 'offline', 'publishing', 'failed']).default('all'),
    offset: z.coerce.number().int().min(0).max(100000).default(0),
    limit: z.coerce.number().int().min(1).max(100).default(8),
  })
  .strict()
export type NewApplication = z.infer<typeof createComputerApp>
export type AppChange = z.infer<typeof changeComputerApp>
export type AppQuery = z.infer<typeof appQuery>
export type AppAccess = z.infer<typeof appAccess>
export type AppSource = { revision: number; entry: string; include: string[] }
export type AppBuild = AppSource & { version: number; createdAt: string; from?: number }
export type AppIntent = { key: string } & (
  | {
      action: 'publish' | 'rollback' | 'start'
      release: AppBuild
      serving?: boolean
      capacitySince?: number
      files?: Record<string, string>
      environment: AppEnvironment | null
    }
  | { action: 'stop' | 'delete' }
)
export type AppPhase = 'publishing' | 'online' | 'offline' | 'failed' | 'stopping' | 'deleting'
export class AppProblem extends Error {
  constructor(
    public readonly code: string,
    public readonly status: 400 | 403 | 404 | 409 | 413 | 429 | 503 = 409,
  ) {
    super(code)
  }
}
export function rejectApp(
  code: string,
  status?: ConstructorParameters<typeof AppProblem>[1],
): never {
  throw new AppProblem(code, status)
}
