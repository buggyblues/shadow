import { z } from 'zod'

export const runtimeSpec = z
  .object({
    cpu: z.number().int().min(1).max(16),
    memoryMiB: z.number().int().min(1536).max(65536),
    diskMiB: z.number().int().min(512),
    idleMinutes: z.number().int().min(0).max(10080),
  })
  .strict()
  .refine((s) => s.diskMiB <= s.memoryMiB - 768)
export type RuntimeSpec = z.infer<typeof runtimeSpec>
export const standard: RuntimeSpec = { cpu: 2, memoryMiB: 1536, diskMiB: 512, idleMinutes: 0 }

export const computerAction = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('resize'),
      generation: z.number().int().positive(),
      spec: runtimeSpec,
    })
    .strict(),
  z
    .object({
      action: z.enum(['start', 'sleep', 'wake', 'stop', 'restart']),
      generation: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      action: z.literal('destroy'),
      generation: z.number().int().nonnegative(),
      deleteDrive: z.literal(true).optional(),
    })
    .strict(),
])
export function stateMount(volume: string, diskMiB: number) {
  return diskMiB
    ? ['--tmpfs', `/state:rw,noexec,nosuid,nodev,size=${diskMiB}m,uid=1000,gid=1000,mode=0700`]
    : ['--mount', 'type=volume,source=shadow-ninoid-' + volume + ',target=/state']
}
export function runtimeLimits(spec: RuntimeSpec) {
  const memory = spec.memoryMiB + 'm'
  return ['--cpus', String(spec.cpu), '--memory', memory, '--memory-swap', memory]
}

export function hostCapacity(cpu: number, memoryMiB: number, env: NodeJS.ProcessEnv = process.env) {
  const budget = (key: string, max: number) =>
    z.coerce
      .number()
      .int()
      .min(1)
      .max(max)
      .parse(env[key.replace('SHADOW_HARNESS_', 'SHADOW_HOST_')] ?? env[key] ?? max)
  return {
    cpu: budget('SHADOW_HARNESS_CPU', cpu),
    memoryMiB: budget('SHADOW_HARNESS_MEMORY_MIB', memoryMiB),
    diskMiB: budget('SHADOW_HARNESS_DISK_MIB', memoryMiB),
  }
}
