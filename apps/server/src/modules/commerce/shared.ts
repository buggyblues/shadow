import { type Context } from 'hono'
import type { AppContainer } from '../../bootstrap/services'

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type ProductMediaResponse = {
  type?: string | null
  url?: string | null
  thumbnailUrl?: string | null
}

export function resolveImageUrl(container: AppContainer, value: unknown) {
  if (typeof value !== 'string' || !value) return value
  const mediaService = container.resolve('mediaService')
  return mediaService.resolveMediaUrl(value, 'image/png', { variant: 'preview' }) ?? value
}

export function resolveProductMedia<T extends { media?: ProductMediaResponse[] | null }>(
  container: AppContainer,
  product: T,
): T {
  if (!product.media?.length) return product
  const mediaService = container.resolve('mediaService')
  return {
    ...product,
    media: product.media.map((item) => {
      const contentType = item.type === 'video' ? 'video/mp4' : 'image/png'
      const url = item.url
        ? (mediaService.resolveMediaUrl(
            item.url,
            contentType,
            item.type === 'video' ? undefined : { variant: 'preview' },
          ) ?? item.url)
        : item.url
      const thumbnailSource = item.thumbnailUrl ?? item.url
      const thumbnailUrl = thumbnailSource
        ? (mediaService.resolveMediaUrl(thumbnailSource, 'image/png', { variant: 'preview' }) ??
          thumbnailSource)
        : item.thumbnailUrl
      return { ...item, url, thumbnailUrl }
    }),
  }
}

export async function resolveProductWithVisibility<
  T extends { id: string; media?: ProductMediaResponse[] | null },
>(container: AppContainer, product: T) {
  const commerceOfferService = container.resolve('commerceOfferService')
  const offer = await commerceOfferService.getDefaultOfferForProduct(product.id)
  return {
    ...resolveProductMedia(container, product),
    defaultOfferId: offer?.id ?? null,
    globalPublic: offer?.visibility === 'public',
  }
}

export function resolveShopMedia<T extends { logoUrl?: string | null; bannerUrl?: string | null }>(
  container: AppContainer,
  shop: T,
): T {
  return {
    ...shop,
    logoUrl: resolveImageUrl(container, shop.logoUrl) as string | null,
    bannerUrl: resolveImageUrl(container, shop.bannerUrl) as string | null,
  }
}

export function resolveEntitlementMedia<
  T extends { metadata?: unknown; shop?: { logoUrl?: string | null } | null },
>(container: AppContainer, entitlement: T): T {
  const metadata =
    entitlement.metadata &&
    typeof entitlement.metadata === 'object' &&
    !Array.isArray(entitlement.metadata)
      ? { ...(entitlement.metadata as Record<string, unknown>) }
      : entitlement.metadata
  if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
    const metadataRecord = metadata as Record<string, unknown>
    const image = metadataRecord.productImageUrl
    if (typeof image === 'string')
      metadataRecord.productImageUrl = resolveImageUrl(container, image)
  }
  return {
    ...entitlement,
    metadata,
    shop: entitlement.shop
      ? {
          ...entitlement.shop,
          logoUrl: resolveImageUrl(container, entitlement.shop.logoUrl) as string | null,
        }
      : entitlement.shop,
  }
}

export function errorResponse(c: Context, code: string, status: number): Response {
  return c.json(
    {
      ok: false,
      error: code,
      code,
    },
    status as Parameters<typeof c.json>[1],
  )
}
