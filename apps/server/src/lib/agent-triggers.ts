import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import { generation } from './harness-contract'
import { turnInput } from './project-agent'
export const createTrigger = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('im'), channelId: z.string().uuid() }).strict(),
  z
    .object({
      kind: z.literal('schedule'),
      prompt: turnInput.shape.text,
      intervalMinutes: z.number().int().min(5).max(10080),
    })
    .strict(),
  z.object({ kind: z.literal('webhook'), prompt: turnInput.shape.text }).strict(),
])
export const updateTrigger = z
  .object({ version: generation, action: z.enum(['pause', 'resume', 'rotate', 'remove']) })
  .strict()
export const digest = (key: string) => createHash('sha256').update(key).digest('hex')
export const issueTriggerSecret = () => randomBytes(32).toString('hex')
// Scope an upstream receipt to the trigger, independently of key rotation.
export function triggerReceipt(trigger: string, receipt: string) {
  const hash = digest('shadow:project:' + trigger + ':' + receipt)
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    '4' + hash.slice(13, 16),
    '8' + hash.slice(17, 20),
    hash.slice(20, 32),
  ].join('-')
}
