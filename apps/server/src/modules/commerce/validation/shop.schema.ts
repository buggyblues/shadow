import { z } from 'zod'
import { commandKey, pageQuery } from '../../../lib/economy-input'

/* ═══════════════ Shop ═══════════════ */

export const updateShopSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  description: z.string().max(2000).nullable().optional(),
  logoUrl: z.string().nullable().optional(),
  bannerUrl: z.string().nullable().optional(),
  visibility: z.enum(['private', 'login_required', 'public']).optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
})

/* ═══════════════ Category ═══════════════ */

export const createCategorySchema = z.object({
  name: z.string().min(1).max(100),
  slug: z.string().min(1).max(100),
  parentId: z.string().uuid().optional(),
  position: z.number().int().min(0).optional(),
  iconUrl: z.string().optional(),
})

export const updateCategorySchema = createCategorySchema.partial()

/* ═══════════════ Product ═══════════════ */

export const mediaItemSchema = z.object({
  type: z.enum(['image', 'video']).optional().default('image'),
  url: z.string().min(1),
  thumbnailUrl: z.string().nullable().optional(),
  position: z.number().int().min(0).optional(),
})

export const skuItemSchema = z.object({
  id: z.string().uuid().optional(),
  specValues: z.array(z.string().max(100)).max(24).optional().default([]),
  price: z.number().int().min(0).max(100000000),
  stock: z.number().int().min(0).max(100000000).optional(),
  imageUrl: z.string().nullable().optional(),
  skuCode: z.string().max(100).nullable().optional(),
  isActive: z.boolean().optional().default(true),
})

export const entitlementConfigSchema = z
  .object({
    resourceType: z.string().min(1).max(80).optional().default('service'),
    resourceId: z.string().trim().min(1).max(512).optional(),
    capability: z.string().min(1).max(80).optional().default('use'),
    durationSeconds: z.number().int().positive().max(315576000).nullable().optional(),
    renewalPeriodSeconds: z.number().int().positive().max(315576000).nullable().optional(),
    repeatable: z.boolean().optional(),
    privilegeDescription: z.string().max(500).optional(),
    skuFiles: z
      .array(
        z
          .object({
            skuCode: z.string().min(1).max(100),
            resourceId: z.string().uuid(),
            privilegeDescription: z.string().trim().max(500).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(250)
      .optional(),
  })
  .refine(
    (value) =>
      !value.skuFiles ||
      (value.resourceType === 'shop_file' &&
        new Set(value.skuFiles.map((file) => file.skuCode)).size === value.skuFiles.length),
    'File options require distinct SKU codes and a shop file',
  )
  .refine(
    (value) =>
      value.resourceType !== 'shop_file' ||
      (value.capability === 'download' && z.string().uuid().safeParse(value.resourceId).success),
    'A shop file requires an upload ID and download capability',
  )

const entitlementConfigListSchema = z.union([
  entitlementConfigSchema,
  z
    .array(entitlementConfigSchema)
    .min(1)
    .max(24)
    .refine((configs) => !configs.some((config) => config.skuFiles)),
])

const productFields = z.object({
  idempotencyKey: commandKey.optional(),
  name: z.string().trim().min(1).max(200),
  slug: z.string().trim().min(1).max(200),
  type: z.enum(['physical', 'entitlement']),
  billingMode: z.enum(['one_time', 'fixed_duration', 'subscription']),
  status: z.enum(['draft', 'active', 'archived']),
  description: z.string().optional(),
  summary: z.string().max(500).optional(),
  basePrice: z.number().int().min(0).max(100000000),
  specNames: z.array(z.string().min(1).max(100)).max(24),
  tags: z.array(z.string().min(1).max(80)).max(20),
  globalPublic: z.boolean().optional(),
  categoryId: z.string().uuid().optional(),
  entitlementConfig: entitlementConfigListSchema.optional(),
  media: z.array(mediaItemSchema).max(50).optional(),
  skus: z.array(skuItemSchema).max(250).optional(),
})

// Only creation supplies defaults. A partial edit must preserve omitted fields.
export const createProductSchema = productFields.extend({
  type: productFields.shape.type.default('physical'),
  billingMode: productFields.shape.billingMode.default('one_time'),
  status: productFields.shape.status.default('draft'),
  basePrice: productFields.shape.basePrice.default(0),
  specNames: productFields.shape.specNames.default([]),
  tags: productFields.shape.tags.default([]),
})

export const updateProductSchema = productFields.partial().extend({
  expectedUpdatedAt: z.string().datetime().optional(),
  categoryId: z.string().uuid().nullable().optional(),
  summary: z.string().max(500).nullable().optional(),
  description: z.string().nullable().optional(),
  status: z.enum(['draft', 'active', 'archived']).optional(),
  media: z.array(mediaItemSchema).max(50).optional(),
  skus: z
    .array(skuItemSchema.extend({ expectedStock: z.number().int().min(0).optional() }))
    .max(250)
    .optional(),
})

/* ═══════════════ Cart ═══════════════ */

export const addToCartSchema = z.object({
  productId: z.string().uuid(),
  skuId: z.string().uuid().optional(),
  quantity: z.number().int().min(1).max(99).optional().default(1),
})

export const updateCartItemSchema = z.object({
  quantity: z.number().int().min(0).max(99),
})

/* ═══════════════ Order ═══════════════ */

export const shippingAddressSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    phone: z.string().trim().min(3).max(48),
    address: z.string().trim().min(1).max(300),
    city: z.string().trim().max(100).optional(),
    state: z.string().trim().max(100).optional(),
    zip: z.string().trim().max(25).optional(),
    country: z.string().trim().max(100).optional(),
  })
  .strict()

export const createOrderSchema = z
  .object({
    shippingAddress: shippingAddressSchema.optional(),
    expectedAmount: z.number().int().positive().max(2147483647),
    idempotencyKey: commandKey,
    items: z
      .array(
        z
          .object({
            productId: z.string().uuid(),
            skuId: z.string().uuid().optional(),
            quantity: z.number().int().min(1).max(99).default(1),
          })
          .strict(),
      )
      .min(1)
      .max(100),
    buyerNote: z.string().max(500).optional(),
  })
  .strict()

export const orderListQuery = pageQuery.extend({
  status: z
    .enum([
      'pending',
      'paid',
      'processing',
      'shipped',
      'delivered',
      'completed',
      'cancelled',
      'refunded',
    ])
    .optional(),
})

export const updateOrderStatusSchema = z.object({
  status: z.enum(['processing', 'shipped', 'delivered', 'completed', 'cancelled', 'refunded']),
  trackingNo: z.string().max(100).optional(),
  sellerNote: z.string().max(500).optional(),
})

/* ═══════════════ Review ═══════════════ */

export const createReviewSchema = z
  .object({
    productId: z.string().uuid(),
    rating: z.number().int().min(1).max(5),
    content: z.string().max(2000).optional(),
    images: z.array(z.string()).max(9).optional(),
    isAnonymous: z.boolean().optional(),
  })
  .strict()
export type CreateReview = z.infer<typeof createReviewSchema>

export const createSupportTicketSchema = z.object({
  productId: z.string().uuid().optional(),
  message: z.string().trim().min(1).max(2000),
  images: z
    .array(
      z
        .string()
        .url()
        .max(2048)
        .regex(/^https?:\/\//i),
    )
    .max(6)
    .optional(),
})

export const updateSupportBotSchema = z.object({
  botUserId: z.string().uuid().nullable().optional(),
})

export const replyReviewSchema = z
  .object({
    reply: z.string().trim().min(1).max(2000),
  })
  .strict()
