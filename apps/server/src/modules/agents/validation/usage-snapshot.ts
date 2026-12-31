import { z } from 'zod'

// Counters are PostgreSQL integers, including the total derived from providers.
const maxCounter = 2147483647
const count = z.number().int().nonnegative().max(maxCounter).nullish()
const cost = z.number().finite().nonnegative().nullish()
const provider = z
  .object({
    provider: z.string().trim().min(1).max(120),
    amountUsd: cost,
    usageLabel: z.string().trim().max(200).nullish(),
    raw: z.string().max(1000).nullish(),
    inputTokens: count,
    outputTokens: count,
    totalTokens: count,
  })
  .strict()

export const usageSnapshotSchema = z
  .object({
    source: z.string().trim().min(1).max(64).default('bot'),
    model: z.string().trim().max(255).nullish(),
    totalUsd: cost,
    inputTokens: count,
    outputTokens: count,
    cacheReadTokens: count,
    cacheWriteTokens: count,
    totalTokens: count,
    providers: z.array(provider).max(20).default([]),
    raw: z.record(z.string(), z.unknown()).optional(),
    generatedAt: z
      .string()
      .datetime()
      .refine((value) => !value.startsWith('0000-') && Number.isFinite(Date.parse(value)))
      .optional(),
  })
  .strict()
  .transform((value, ctx) => {
    const tokens = value.providers.flatMap((p) => (p.totalTokens == null ? [] : [p.totalTokens]))
    const totalTokens =
      value.totalTokens ?? (tokens.length ? tokens.reduce((a, b) => a + b, 0) : null)
    if (totalTokens !== null && totalTokens > maxCounter) {
      ctx.addIssue({
        code: 'custom',
        path: ['totalTokens'],
        message: 'Provider token total is too large',
      })
      return z.NEVER
    }
    return { ...value, totalTokens }
  })

export type BotUsageSnapshot = z.infer<typeof usageSnapshotSchema>
