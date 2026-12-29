import { z } from 'zod'
import { isChannelTopic } from '../channel-visibility'

const channelTopic = z.string().max(1024).refine(isChannelTopic, 'Reserved channel topic')

export const createChannelSchema = z.object({
  name: z
    .string()
    .min(1, 'Channel name is required')
    .max(100, 'Channel name must be at most 100 characters'),
  type: z.enum(['text', 'voice', 'announcement']).default('text'),
  topic: channelTopic.optional(),
  isPrivate: z.boolean().optional(),
})

export const updateChannelSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  type: z.enum(['text', 'voice', 'announcement']).optional(),
  topic: channelTopic.nullable().optional(),
  position: z.number().int().min(0).optional(),
  isPrivate: z.boolean().optional(),
})

export const channelPositionsSchema = z.object({
  positions: z
    .array(
      z.object({
        id: z.string().uuid(),
        position: z.number().int().min(0),
      }),
    )
    .min(1, 'Positions array cannot be empty')
    .max(500),
})

export type CreateChannelInput = z.infer<typeof createChannelSchema>
export type UpdateChannelInput = z.infer<typeof updateChannelSchema>
export type ChannelPositionsInput = z.infer<typeof channelPositionsSchema>
