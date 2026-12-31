import { z } from 'zod'
import { MiB, workspacePath as name, validTree } from './workspace-limits'

const text = z
  .string()
  .max(32768)
  .refine(
    (v) => !v.includes('\0') && Buffer.byteLength(v) <= 32768 && Buffer.from(v).toString() === v,
  )

export const files = z
  .array(z.object({ name, content: text }).strict())
  .max(8)
  .refine(
    (list) =>
      validTree(list) && list.reduce((n, f) => n + Buffer.byteLength(f.content), 0) <= 32768,
  )
const timeoutSeconds = z.number().int().min(1).max(300).default(30)
export const revision = z.number().int().min(1).max(2147483646)
const workspace = z
  .object({ workspaceId: z.string().uuid(), revision, writeBack: z.boolean().default(false) })
  .strict()
export type WorkspaceRef = z.infer<typeof workspace>
export function mergeFiles(base: z.infer<typeof files>, changes: z.infer<typeof files>) {
  return files.safeParse(
    Array.from(new Map([...base, ...changes].map((file) => [file.name, file])).values()),
  )
}
export const submitSchema = z.union([
  z.object({ task: z.literal('text-stats'), input: text, timeoutSeconds }).strict(),
  z
    .object({
      task: z.enum(['node', 'python']),
      input: text,
      timeoutSeconds,
      files: files.default([]),
      workspace: workspace.optional(),
      outputs: z
        .array(name)
        .max(8)
        .refine((v) => new Set(v).size === v.length)
        .default([]),
    })
    .strict()
    .refine(
      (v) =>
        !v.workspace || (v.files.length === 0 && (!v.workspace.writeBack || v.outputs.length > 0)),
    ),
])
export const artifacts = z
  .array(
    z.union([
      z.object({ name, content: text }).strict(),
      z
        .object({
          name,
          encoding: z.literal('base64'),
          content: z
            .string()
            .max(5592408)
            .refine((s) => Buffer.from(s, 'base64').toString('base64') === s),
        })
        .strict(),
    ]),
  )
  .max(8)
  .refine(
    (list) =>
      validTree(list) &&
      list.reduce(
        (sum, f) => sum + Buffer.byteLength(f.content, 'encoding' in f ? 'base64' : 'utf8'),
        0,
      ) <= 4194304,
  )
export const executionResult = z
  .object({
    stdout: text.refine((s) => s.length <= 8192),
    stderr: text.refine((s) => s.length <= 8192),
    exitCode: z.number().int().min(0).max(255).nullable(),
    error: z.enum(['log_limit', 'process_failed', 'invalid_output']).nullable(),
    files: artifacts,
  })
  .strict()
  .refine((v) => v.error !== null || v.exitCode === 0)
export type ExecutionResult = z.infer<typeof executionResult>
export function codeUsers(value = process.env.SHADOW_SANDBOX_CODE_USERS ?? '') {
  return value
    .split(',')
    .map((v) => v.trim())
    .filter((v) => z.string().uuid().safeParse(v).success)
}

// Reserve headroom for base64 expansion, escaped text, filenames and both logs.
// The output budget is independent of the content-addressed workspace quota.
export const sandboxLimits = {
  pendingPerOwner: 32,
  runningPerOwner: 2,
  outputBytes: 256 * MiB,
  statsReserve: 64,
  codeReserve: 6 * MiB,
  queueSeconds: 900,
  retentionHours: 168,
} as const

export function canQueueSandbox(
  active: number,
  reserved: number,
  task: z.infer<typeof submitSchema>['task'],
) {
  const needed = task === 'text-stats' ? sandboxLimits.statsReserve : sandboxLimits.codeReserve
  return active < sandboxLimits.pendingPerOwner && reserved + needed <= sandboxLimits.outputBytes
}
