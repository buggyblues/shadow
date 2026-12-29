import { z } from 'zod'
import { BOT_MODES, DEFAULT_BOT_MODE } from '../public-profile'

const botFields = z.object({
  name: z.string().trim().min(1).max(64),
  description: z.string().max(500).optional(),
  avatarUrl: z.string().min(1).nullable().optional(),
  botMode: z.enum(BOT_MODES),
  allowedServerIds: z.array(z.string().uuid()).max(100),
})

export const createBotSchema = botFields
  .extend({
    username: z
      .string()
      .min(2)
      .max(32)
      .regex(
        /^[a-zA-Z0-9_-]+$/,
        'Username can only contain letters, numbers, hyphens, and underscores',
      ),
    kernelType: z.string().trim().min(1).max(50).default('external'),
    config: z.record(z.string(), z.unknown()).default({}),
    botMode: botFields.shape.botMode.default(DEFAULT_BOT_MODE),
    allowedServerIds: botFields.shape.allowedServerIds.default([]),
  })
  .strict()

export type CreateBotInput = z.infer<typeof createBotSchema>

export const updateBotSchema = botFields
  .partial()
  .extend({
    enabled: z.boolean().optional(),
  })
  .strict()
  .refine((input) => Object.keys(input).length > 0, 'At least one Bot field is required')

export type UpdateBotInput = z.infer<typeof updateBotSchema>
