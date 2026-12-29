import { z } from 'zod'
import { commandKey, pageQuery } from '../../../lib/economy-input'

export const rentalDuration = z.number().int().min(1).max(8760)
export const rentalQuoteQuery = z
  .object({ durationHours: z.coerce.number().pipe(rentalDuration) })
  .strict()
export const rentalQuoteId = z.string().regex(/^[0-9a-f]{64}$/)
export const contractPageQuery = pageQuery.extend({
  role: z.enum(['tenant', 'owner']).optional(),
  status: z
    .enum(['pending', 'active', 'completed', 'cancelled', 'violated', 'disputed'])
    .optional(),
})

/* ═══════════════ Bot listing ═══════════════ */

export const deviceInfoSchema = z
  .object({
    model: z.string().max(100).optional(),
    cpu: z.string().max(100).optional(),
    ram: z.string().max(50).optional(),
    storage: z.string().max(50).optional(),
    gpu: z.string().max(100).optional(),
  })
  .strict()

const rentalDate = z.string().datetime({ offset: true })
const listingFields = z.object({
  botId: z.string().uuid().optional(),
  title: z.string().trim().min(1).max(200),
  description: z.string().max(5000).optional(),
  skills: z.array(z.string().max(50)).max(20),
  guidelines: z.string().max(5000).optional(),
  deviceTier: z.enum(['high_end', 'mid_range', 'low_end']),
  osType: z.enum(['macos', 'windows', 'linux']),
  deviceInfo: deviceInfoSchema.optional(),
  softwareTools: z.array(z.string().max(100)).max(50),
  tokenFeePassthrough: z.boolean(),
  depositAmount: z.number().int().min(0).max(1_000_000),
  baseDailyRate: z.number().int().min(0).max(100_000),
  messageFee: z.number().int().min(0).max(100_000),
  listingStatus: z.enum(['draft', 'active']),
  availableFrom: rentalDate.optional(),
  availableUntil: rentalDate.nullable().optional(),
  tags: z.array(z.string().max(30)).max(10),
})

// Only creation supplies defaults. A partial edit must preserve omitted fields.
export const createListingSchema = listingFields
  .extend({
    skills: listingFields.shape.skills.default([]),
    deviceTier: listingFields.shape.deviceTier.default('mid_range'),
    osType: listingFields.shape.osType.default('macos'),
    softwareTools: listingFields.shape.softwareTools.default([]),
    tokenFeePassthrough: listingFields.shape.tokenFeePassthrough.default(true),
    depositAmount: listingFields.shape.depositAmount.default(0),
    listingStatus: listingFields.shape.listingStatus.default('draft'),
    tags: listingFields.shape.tags.default([]),
  })
  .strict()
export type ListingCreate = z.input<typeof createListingSchema>
export type ListingUpdate = z.input<typeof updateListingSchema>

export const updateListingSchema = listingFields
  .partial()
  .extend({
    botId: listingFields.shape.botId.nullable(),
    availableFrom: rentalDate.nullable().optional(),
    listingStatus: z.enum(['draft', 'active', 'paused', 'closed']).optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, 'Empty listing update')

export const signContractSchema = z
  .object({
    listingId: z.string().uuid().toLowerCase(),
    idempotencyKey: commandKey,
    quoteId: rentalQuoteId,
    durationHours: rentalDuration,
    agreedToTerms: z.literal(true),
  })
  .strict()
export const terminateContractSchema = z.object({
  reason: z.string().max(500).optional(),
  idempotencyKey: commandKey,
})

/* ═══════════════ Usage Record ═══════════════ */

export const recordUsageSchema = z.object({
  usageEventId: z.string().min(8).max(120).optional(),
  startedAt: z.string().datetime({ offset: true }),
  endedAt: z.string().datetime({ offset: true }).optional(),
  durationMinutes: z.number().int().min(1).max(1440),
  tokensConsumed: z.number().int().min(0).max(2147483647).optional().default(0),
})

/* ═══════════════ Violation ═══════════════ */

export const reportViolationSchema = z.object({
  violationType: z.enum(['owner_self_use', 'tenant_abuse', 'terms_violation', 'other']),
  description: z.string().max(2000).optional(),
  idempotencyKey: commandKey,
})

/* ═══════════════ Browse / Search ═══════════════ */

export const browseListingsSchema = z
  .object({
    keyword: z.string().max(100).optional(),
    tags: z.preprocess(
      (v) => (typeof v === 'string' ? [v] : v),
      z.array(z.string().min(1).max(30)).max(10).optional(),
    ),
    minPrice: z.coerce.number().int().min(0).max(2147483647).optional(),
    maxPrice: z.coerce.number().int().min(0).max(2147483647).optional(),
    deviceTier: z
      .string()
      .max(50)
      .regex(/^(high_end|mid_range|low_end)(,(high_end|mid_range|low_end))*$/)
      .optional(),
    osType: z
      .string()
      .max(50)
      .regex(/^(macos|windows|linux)(,(macos|windows|linux))*$/)
      .optional(),
    sortBy: z.enum(['popular', 'newest', 'price-asc', 'price-desc']).optional().default('popular'),
    limit: z.coerce.number().int().min(1).max(100).optional().default(20),
    offset: z.coerce.number().int().min(0).max(99999999).optional().default(0),
  })
  .strict()
