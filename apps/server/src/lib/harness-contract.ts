import { type SQL, sql } from 'drizzle-orm'
import { z } from 'zod'
import pins from './harness-runtimes.json' with { type: 'json' }

const slug = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/)
const release = z
  .object({
    releaseId: slug,
    harnessId: slug,
    harnessVersion: slug,
    sdkVersion: slug,
    imageId: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  })
  .strict()
export type HarnessRelease = z.infer<typeof release>

// A release name and image digest are pinned by the operator's catalog. Only
// these worker protocols may receive a project lease or a model credential.
// Generated from the machine preset with Ninoid's harness-runtimes.mjs
// --worker-pins. This static contract grants no image or project authority.
type Provider = keyof typeof pins
const providers = Object.keys(pins) as Provider[]
export const agentProvider = z.enum(providers as [Provider, ...Provider[]])

export function studioProvider(id?: string): id is Provider {
  return !!id && Object.hasOwn(pins, id) && 'family' in pins[id as Provider]
}

export function studioModel(provider: Provider, model?: string) {
  const pin = pins[provider]
  return (
    'family' in pin &&
    !!model &&
    model.startsWith(pin.family + '/') &&
    /^[a-z][a-z0-9_-]{0,31}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,112}$/.test(model)
  )
}

function pinnedHarness(r: HarnessRelease) {
  for (const id of agentProvider.options) {
    const pin = pins[id]
    if (
      r.harnessId === pin.harnessId &&
      r.harnessVersion === pin.harnessVersion &&
      r.sdkVersion === pin.sdkVersion
    )
      return {
        id,
        version: pin.harnessVersion,
        releaseId: r.releaseId,
        standalone: 'standalone' in pin,
      }
  }
  return null
}

export function agentHarness(r?: HarnessRelease) {
  return r && release.safeParse(r).success ? pinnedHarness(r) : null
}

export function agentReleaseSql(column: SQL) {
  const predicates = Object.values(pins).map(
    (pin) =>
      sql`(${column}->>'harnessId'=${pin.harnessId} and ${column}->>'harnessVersion'=${pin.harnessVersion} and ${column}->>'sdkVersion'=${pin.sdkVersion})`,
  )
  return sql`(${sql.join(predicates, sql` or `)})`
}

export function supportedRelease(r: HarnessRelease) {
  return release.safeParse(r).success && (!r.harnessId.startsWith('ninoid-') || !!pinnedHarness(r))
}

export function harnessCatalog(raw = process.env.SHADOW_HARNESS_RELEASES ?? '[]') {
  const all = z.array(release).parse(JSON.parse(raw))
  const catalog = new Map(all.map((r) => [r.releaseId, r]))
  if (catalog.size !== all.length) throw Error('Duplicate Harness release')
  return catalog
}
export const generation = z.number().int().positive().max(2147483646)
export const createHosting = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .refine((s) => !s.includes('\0') && Buffer.from(s).toString() === s),
    releaseId: slug,
  })
  .strict()
export const publishHosting = z.object({ generation, releaseId: slug }).strict()
export const hostingAction = z.union([
  z.object({ generation, action: z.enum(['start', 'drain', 'stop']) }).strict(),
  z.object({ generation, action: z.literal('rollback'), revision: generation }).strict(),
])
export const checkpointRequest = z
  .object({
    ticket: z.string().uuid(),
    base: z.number().int().min(0).max(2147483646),
    runtimeOwner: z.string().uuid().optional(),
  })
  .strict()
export const heartbeat = z
  .object({
    protocol: z.literal(1),
    harnessId: slug,
    harnessVersion: slug,
    sdkVersion: slug,
    accepting: z.boolean(),
    checkpoint: checkpointRequest.optional(),
    initializing: z.boolean().optional(),
    active: z.number().int().min(0).max(1),
  })
  .strict()
export function approved(catalog: Map<string, HarnessRelease>, saved: HarnessRelease) {
  const current = catalog.get(saved.releaseId)
  return (
    !!current &&
    supportedRelease(saved) &&
    current.releaseId === saved.releaseId &&
    current.imageId === saved.imageId &&
    current.harnessId === saved.harnessId &&
    current.harnessVersion === saved.harnessVersion &&
    current.sdkVersion === saved.sdkVersion
  )
}
