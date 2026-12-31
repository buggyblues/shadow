import { z } from 'zod'

const ids = z.array(z.string().uuid().toLowerCase()).max(50)
const config = z
  .object({
    replyToUsers: ids.optional(),
    keywords: z.array(z.string().min(1).max(120)).max(50).optional(),
    replyToBots: z.boolean().optional(),
    botBlacklist: ids.optional(),
    botWhitelist: ids.optional(),
    smartReply: z.boolean().optional(),
  })
  .strict()

const voice = z
  .object({
    listen: z.boolean().optional(),
    autoJoin: z.boolean().optional(),
    consumeAudio: z.boolean().optional(),
    consumeScreenShare: z.boolean().optional(),
    screenshotIntervalSeconds: z.number().int().min(5).max(3600).nullable().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0)

const patch = z
  .object({
    serverId: z.string().uuid().toLowerCase(),
    channelId: z.string().uuid().toLowerCase().optional().nullable(),
    listen: z.boolean().optional(),
    reply: z.boolean().optional(),
    mentionOnly: z.boolean().optional(),
    config: config.optional(),
    voice: voice.optional(),
  })
  .strict()

export type PolicyPatch = z.infer<typeof patch>
export const editsText = (p: PolicyPatch) =>
  p.listen !== undefined ||
  p.reply !== undefined ||
  p.mentionOnly !== undefined ||
  p.config !== undefined
export const patches = z
  .object({
    policies: z
      .array(
        patch.refine(
          (p) => (editsText(p) || p.voice !== undefined) && (!p.voice || p.channelId != null),
        ),
      )
      .min(1)
      .max(50)
      .refine(
        (rows) =>
          new Set(rows.map((p) => (p.serverId + ':' + (p.channelId ?? '')).toLowerCase())).size ===
          rows.length,
        'Duplicate policy target',
      ),
  })
  .strict()
