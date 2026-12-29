import { z } from 'zod'

export const commandKey = z.string().trim().min(8).max(200)
export const economicReason = z.string().trim().min(3).max(300)
export const price = z.number().int().min(1).max(100000000)
export const pageQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(30),
    offset: z.coerce.number().int().min(0).max(99999999).default(0),
  })
  .strict()
