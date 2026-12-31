import { and, asc, desc, eq, ilike, inArray, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { AppContainer } from '../../bootstrap/services'
import * as schema from '../../db/schema'
import { resolveAvatarUrl } from '../../lib/avatar-url'
import type { MediaVariant } from '../storage/services/media.service'
import { recommendMarketplaceCategories } from './discover-marketplace'
import { eligibleOfferSeller } from './merchant-policy'

function resolvePreviewImage(
  mediaService: {
    resolveMediaUrl: (
      mediaUrl: string | null | undefined,
      fallbackContentType?: string,
      options?: { variant?: MediaVariant },
    ) => string | null
  },
  mediaUrl: string | null | undefined,
): string | null {
  return mediaUrl
    ? (mediaService.resolveMediaUrl(mediaUrl, 'image/png', { variant: 'preview' }) ?? mediaUrl)
    : null
}

function resolveIdentityImage(
  mediaService: Parameters<typeof resolveAvatarUrl>[0],
  mediaUrl: string | null | undefined,
): string | null {
  return resolveAvatarUrl(mediaService, mediaUrl)
}

function marketplaceTagConditions(tags: string[]) {
  const normalized = [...new Set(tags.map((tag) => tag.trim()).filter(Boolean))]
  if (normalized.length === 0) return undefined
  return or(
    ...normalized.map((tag) => sql`${schema.products.tags} @> ${JSON.stringify([tag])}::jsonb`),
  )
}

// The selected offer must be the same default as the product and checkout.
// Publishing a separate targeted promotion must never publish the catalog.
function marketplacePublicProductConditions() {
  const { commerceOffers: o, shops: s, products: p, servers: t } = schema
  return [
    eq(p.status, 'active'),
    eq(s.status, 'active'),
    eq(o.status, 'active'),
    eq(o.visibility, 'public'),
    eq(o.shopId, s.id),
    sql`${o.id}=(select d.id from commerce_offers d where d.product_id=${p.id}
       and d.metadata->'defaultOffer'='true'::jsonb order by d.created_at desc,d.id desc limit 1)`,
    sql`(${o.startsAt} is null or ${o.startsAt}<=statement_timestamp())
       and (${o.expiresAt} is null or ${o.expiresAt}>statement_timestamp())`,
    eligibleOfferSeller(),
    or(
      and(
        eq(s.scopeKind, 'server'),
        eq(t.isPublic, true),
        inArray(s.visibility, ['public', 'login_required']),
      ),
      and(eq(s.scopeKind, 'user'), eq(s.visibility, 'public')),
    )!,
  ]
}
const keyword = z.string().trim().max(160).optional()
function count(max: number, fallback: number) {
  return z.coerce
    .number()
    .int()
    .min(1)
    .max(2147483647)
    .default(fallback)
    .transform((n) => Math.min(n, max))
}
export const categoryQuery = z.object({ limit: count(24, 12), q: keyword })
export const shopQuery = z.object({ limit: count(24, 8), q: keyword })
export const productQuery = z
  .object({
    limit: count(72, 24),
    offset: z.coerce.number().int().min(0).max(1000000).default(0),
    q: keyword,
    scope: z.enum(['user', 'server']).optional(),
    tag: keyword,
  })
  .strict()

function conditions(keyword?: string, scope?: string, tags: string[] = []) {
  const like = keyword ? `%${keyword}%` : undefined
  const productConditions = marketplacePublicProductConditions()
  if (scope === 'server') productConditions.push(eq(schema.shops.scopeKind, 'server'))
  if (scope === 'user') productConditions.push(eq(schema.shops.scopeKind, 'user'))
  const tagCondition = marketplaceTagConditions(tags)
  if (tagCondition) productConditions.push(tagCondition)
  if (like) {
    productConditions.push(
      or(
        ilike(schema.products.name, like),
        ilike(schema.products.summary, like),
        ilike(schema.products.description, like),
        sql`${schema.products.tags}::text ILIKE ${like}`,
        ilike(schema.shops.name, like),
        ilike(schema.servers.name, like),
        ilike(schema.users.username, like),
        ilike(schema.users.displayName, like),
      )!,
    )
  }

  return productConditions
}

export async function marketplaceProducts(
  container: AppContainer,
  input: z.infer<typeof productQuery>,
) {
  const db = container.resolve('db'),
    mediaService = container.resolve('mediaService')
  const { limit, offset, scope } = input
  const keyword = input.q && input.q.length >= 2 ? input.q : undefined
  const tags = input.tag ? [input.tag] : []
  const productConditions = conditions(keyword, scope, tags)
  const baseQuery = db
    .select({
      product: schema.products,
      offerId: schema.commerceOffers.id,
      override: schema.commerceOffers.priceOverride,
      count: sql<number>`count(*) over()::int`,
      shop: schema.shops,
      server: {
        id: schema.servers.id,
        name: schema.servers.name,
        slug: schema.servers.slug,
        iconUrl: schema.servers.iconUrl,
      },
      owner: {
        id: schema.users.id,
        username: schema.users.username,
        displayName: schema.users.displayName,
        avatarUrl: schema.users.avatarUrl,
      },
    })
    .from(schema.products)
    .innerJoin(schema.commerceOffers, eq(schema.commerceOffers.productId, schema.products.id))
    .innerJoin(schema.shops, eq(schema.products.shopId, schema.shops.id))
    .leftJoin(schema.servers, eq(schema.shops.serverId, schema.servers.id))
    .leftJoin(schema.users, eq(schema.shops.ownerUserId, schema.users.id))
    .where(and(...productConditions))
    .orderBy(
      desc(schema.products.salesCount),
      desc(schema.products.ratingCount),
      desc(schema.products.updatedAt),
      schema.products.id,
    )
    .limit(limit)
    .offset(offset)

  const productRows = await baseQuery
  let total = productRows[0]?.count ?? 0
  if (offset > 0 && !productRows.length) {
    const [row] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.products)
      .innerJoin(schema.commerceOffers, eq(schema.commerceOffers.productId, schema.products.id))
      .innerJoin(schema.shops, eq(schema.products.shopId, schema.shops.id))
      .leftJoin(schema.servers, eq(schema.shops.serverId, schema.servers.id))
      .leftJoin(schema.users, eq(schema.shops.ownerUserId, schema.users.id))
      .where(and(...productConditions))
    total = row?.count ?? 0
  }
  const assets = schema.productMedia
  const mediaRows = productRows.length
    ? await db
        .select()
        .from(assets)
        .where(
          inArray(
            assets.productId,
            productRows.map((row) => row.product.id),
          ),
        )
        .orderBy(asc(assets.position), assets.id)
    : []
  const byProduct = new Map<string, typeof mediaRows>()
  for (const item of mediaRows) {
    const group = byProduct.get(item.productId)
    if (group) group.push(item)
    else byProduct.set(item.productId, [item])
  }
  const products = []
  for (const row of productRows) {
    const media = byProduct.get(row.product.id) ?? []
    const imageUrl = resolvePreviewImage(
      mediaService,
      media[0]?.thumbnailUrl ?? media[0]?.url ?? null,
    )
    products.push({
      id: row.product.id,
      name: row.product.name,
      summary: row.product.summary,
      description: row.product.description,
      type: row.product.type,
      billingMode: row.product.billingMode,
      price: row.override ?? row.product.basePrice,
      defaultOfferId: row.offerId,
      basePrice: row.product.basePrice,
      currency: row.product.currency,
      tags: row.product.tags ?? [],
      entitlementConfig: row.product.entitlementConfig ?? null,
      globalPublic: true,
      salesCount: row.product.salesCount,
      ratingCount: row.product.ratingCount,
      avgRating: row.product.avgRating,
      imageUrl,
      media: media.map((item) => ({
        ...item,
        url: resolvePreviewImage(mediaService, item.url),
        thumbnailUrl: resolvePreviewImage(mediaService, item.thumbnailUrl ?? item.url),
      })),
      shop: {
        id: row.shop.id,
        name: row.shop.name,
        scopeKind: row.shop.scopeKind,
        logoUrl: resolvePreviewImage(mediaService, row.shop.logoUrl),
        bannerUrl: resolvePreviewImage(mediaService, row.shop.bannerUrl),
        server: row.server?.id
          ? {
              id: row.server.id,
              name: row.server.name,
              slug: row.server.slug,
              iconUrl: resolveIdentityImage(mediaService, row.server.iconUrl),
            }
          : null,
        owner: row.owner?.id
          ? {
              id: row.owner.id,
              username: row.owner.username,
              displayName: row.owner.displayName,
              avatarUrl: resolveIdentityImage(mediaService, row.owner.avatarUrl),
            }
          : null,
      },
      links: {
        product: `/app/shop/products/${row.product.id}`,
        shop: row.server?.id
          ? `/app/servers/${row.server.slug ?? row.server.id}/shop`
          : row.owner?.id
            ? `/app/shop/users/${row.owner.id}?view=buyer`
            : null,
        server: row.server?.id ? `/app/servers/${row.server.slug ?? row.server.id}` : null,
        providerProfile: row.owner?.id ? `/app/profile/${row.owner.id}` : null,
      },
    })
  }

  return {
    products,
    total,
    hasMore: offset + products.length < total,
    filters: { q: keyword ?? null, tags, scope: scope ?? null },
  }
}

export async function marketplaceShops(container: AppContainer, input: z.infer<typeof shopQuery>) {
  const db = container.resolve('db'),
    mediaService = container.resolve('mediaService')
  const limit = input.limit
  const like = input.q && input.q.length >= 2 ? `%${input.q}%` : undefined
  const shopConditions = marketplacePublicProductConditions()
  if (like)
    shopConditions.push(
      or(
        ilike(schema.shops.name, like),
        ilike(schema.shops.description, like),
        ilike(schema.servers.name, like),
        ilike(schema.users.username, like),
        ilike(schema.users.displayName, like),
      )!,
    )
  const shopRows = await db
    .select({
      shop: schema.shops,
      server: {
        id: schema.servers.id,
        name: schema.servers.name,
        slug: schema.servers.slug,
        iconUrl: schema.servers.iconUrl,
      },
      owner: {
        id: schema.users.id,
        username: schema.users.username,
        displayName: schema.users.displayName,
        avatarUrl: schema.users.avatarUrl,
      },
      total: sql<number>`count(*) over()::int`,
      productCount: sql<number>`count(distinct ${schema.products.id})::int`,
    })
    .from(schema.shops)
    .innerJoin(schema.products, eq(schema.products.shopId, schema.shops.id))
    .innerJoin(schema.commerceOffers, eq(schema.commerceOffers.productId, schema.products.id))
    .leftJoin(schema.servers, eq(schema.shops.serverId, schema.servers.id))
    .leftJoin(schema.users, eq(schema.shops.ownerUserId, schema.users.id))
    .where(and(...shopConditions))
    .groupBy(schema.shops.id, schema.servers.id, schema.users.id)
    .orderBy(
      desc(sql`count(distinct ${schema.products.id})`),
      desc(schema.shops.updatedAt),
      schema.shops.id,
    )
    .limit(limit)

  return {
    total: shopRows[0]?.total ?? 0,
    items: shopRows.map(({ shop, server, owner, productCount }) => ({
      id: shop.id,
      name: shop.name,
      description: shop.description,
      scopeKind: shop.scopeKind,
      logoUrl: resolvePreviewImage(mediaService, shop.logoUrl),
      bannerUrl: resolvePreviewImage(mediaService, shop.bannerUrl),
      productCount,
      server: server?.id
        ? {
            id: server.id,
            name: server.name,
            slug: server.slug,
            iconUrl: resolveIdentityImage(mediaService, server.iconUrl),
          }
        : null,
      owner: owner?.id
        ? {
            id: owner.id,
            username: owner.username,
            displayName: owner.displayName,
            avatarUrl: resolveIdentityImage(mediaService, owner.avatarUrl),
          }
        : null,
    })),
  }
}

export async function marketplaceCategories(
  container: AppContainer,
  input: z.infer<typeof categoryQuery>,
) {
  const db = container.resolve('db'),
    limit = input.limit
  const keyword = input.q && input.q.length >= 2 ? input.q : undefined
  const selected = conditions(keyword)
  const rows = await db
    .select({
      productId: schema.products.id,
      tags: schema.products.tags,
      salesCount: schema.products.salesCount,
      ratingCount: schema.products.ratingCount,
      avgRating: schema.products.avgRating,
      updatedAt: schema.products.updatedAt,
    })
    .from(schema.products)
    .innerJoin(schema.commerceOffers, eq(schema.commerceOffers.productId, schema.products.id))
    .innerJoin(schema.shops, eq(schema.products.shopId, schema.shops.id))
    .leftJoin(schema.servers, eq(schema.shops.serverId, schema.servers.id))
    .leftJoin(schema.users, eq(schema.shops.ownerUserId, schema.users.id))
    .where(and(...selected))
    .groupBy(
      schema.products.id,
      schema.products.tags,
      schema.products.salesCount,
      schema.products.ratingCount,
      schema.products.avgRating,
      schema.products.updatedAt,
    )
    .orderBy(
      desc(schema.products.salesCount),
      desc(schema.products.ratingCount),
      desc(schema.products.updatedAt),
    )
    .limit(300)

  const recommendedCategories = recommendMarketplaceCategories(rows)
  const categories = recommendedCategories.slice(0, limit)

  return {
    categories,
    total: recommendedCategories.length,
    filters: { q: keyword ?? null },
  }
}
