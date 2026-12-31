import { z } from 'zod'
export const voiceJoinSchema = z.object({
  clientId: z.string().max(120).nullable().optional(),
  muted: z.boolean().optional(),
  deafened: z.boolean().optional(),
})

export const voiceParticipantSelectorSchema = z.object({
  clientId: z.string().max(120).nullable().optional(),
})

export const voiceStatePatchSchema = z.object({
  clientId: z.string().max(120).nullable().optional(),
  muted: z.boolean().optional(),
  deafened: z.boolean().optional(),
  speaking: z.boolean().optional(),
  screenSharing: z.boolean().optional(),
})
