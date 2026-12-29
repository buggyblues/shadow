import type { AppContainer } from '../../bootstrap/services'
import { apiError } from '../../lib/api-error'
import { resolveImageUrl, resolveProductMedia } from './shared'
import type { Hono } from 'hono'

function resolveIdentityImageUrl(container: AppContainer, value: unknown) {
  if (typeof value !== 'string' || !value) return value
  const mediaService = container.resolve('mediaService')
  return mediaService.resolveAvatarUrl(value) ?? value
}
export function registerShopProductContext(h: Hono, container: AppContainer) {
  h.get('/commerce/products/:productId/context', async (c) => {
    const user = c.get('user')
    return c.json(await resolveCommerceProductContext(c.req.param('productId'), user.userId))
  })

  /* ─── Helpers ─── */

  async function resolveCommerceProductContext(productId: string, viewerUserId: string) {
    const productService = container.resolve('productService')
    const shopScopeService = container.resolve('shopScopeService')
    const commerceOfferService = container.resolve('commerceOfferService')
    const serverDao = container.resolve('serverDao')
    const userDao = container.resolve('userDao')
    const agentDao = container.resolve('agentDao')

    const product = await productService.getProductDetail(productId)
    const shop = await shopScopeService.requireVisibleShop(product.shopId, viewerUserId)
    if (product.status !== 'active') {
      const managedShop = await shopScopeService
        .requireShopManager(product.shopId, viewerUserId)
        .catch(() => null)
      if (!managedShop) throw apiError('PRODUCT_NOT_FOUND', 404)
    }

    const server = shop.serverId ? await serverDao.findById(shop.serverId) : null
    const providerUserId = shop.ownerUserId ?? server?.ownerId ?? null
    const provider = providerUserId ? await userDao.findById(providerUserId) : null
    const bot = providerUserId ? await agentDao.findByUserId(providerUserId) : null
    const offer = await commerceOfferService.getDefaultOfferForProduct(product.id)
    const deliverables = offer ? await commerceOfferService.listDeliverablesForOffer(offer.id) : []
    const entitlementConfig = Array.isArray(product.entitlementConfig)
      ? product.entitlementConfig[0]
      : product.entitlementConfig
    const productHref = `/app/shop/products/${product.id}`
    const shopHref = server
      ? `/app/servers/${server.slug ?? server.id}/shop`
      : shop.ownerUserId
        ? `/app/shop/users/${shop.ownerUserId}?view=buyer`
        : null
    const serverHref = server ? `/app/servers/${server.slug ?? server.id}` : null
    const providerProfileHref = providerUserId ? `/app/profile/${providerUserId}` : null

    return {
      product: resolveProductMedia(container, product),
      shop: {
        ...shop,
        logoUrl: resolveImageUrl(container, shop.logoUrl) as string | null,
        bannerUrl: resolveImageUrl(container, shop.bannerUrl) as string | null,
      },
      server: server
        ? {
            id: server.id,
            name: server.name,
            slug: server.slug,
            description: server.description,
            iconUrl: resolveIdentityImageUrl(container, server.iconUrl) as string | null,
            bannerUrl: resolveImageUrl(container, server.bannerUrl) as string | null,
            ownerId: server.ownerId,
          }
        : null,
      provider: provider
        ? {
            id: provider.id,
            username: provider.username,
            displayName: provider.displayName,
            avatarUrl: resolveIdentityImageUrl(container, provider.avatarUrl) as string | null,
            isBot: provider.isBot,
          }
        : null,
      bot: bot
        ? {
            id: bot.id,
            userId: bot.userId,
            ownerId: bot.ownerId,
            status: bot.status,
            totalOnlineSeconds: bot.totalOnlineSeconds,
            lastHeartbeat: bot.lastHeartbeat,
          }
        : null,
      offer: offer
        ? {
            id: offer.id,
            status: offer.status,
            priceOverride: offer.priceOverride,
            currency: offer.currency,
            allowedSurfaces: offer.allowedSurfaces,
            sellerUserId: offer.sellerUserId,
            sellerBotUserId: offer.sellerBotUserId,
          }
        : null,
      fulfillment: {
        status: 'ready_to_purchase',
        resourceType: entitlementConfig?.resourceType ?? null,
        resourceId: entitlementConfig?.resourceId ?? null,
        capability: entitlementConfig?.capability ?? null,
        deliverables: deliverables.map((deliverable) => ({
          id: deliverable.id,
          kind: deliverable.kind,
          resourceType: deliverable.resourceType,
          resourceId: deliverable.resourceId,
          deliveryTiming: deliverable.deliveryTiming,
          status: deliverable.status,
        })),
      },
      refund: {
        policy: 'order_bound',
        status: 'available_after_purchase',
        supportPath: '/app/settings/wallet',
      },
      credit: {
        salesCount: product.salesCount ?? 0,
        avgRating: product.avgRating ?? 0,
        ratingCount: product.ratingCount ?? 0,
        completedOrders: product.salesCount ?? 0,
      },
      links: {
        product: productHref,
        shop: shopHref,
        server: serverHref,
        providerProfile: providerProfileHref,
        botProfile: bot ? `/app/profile/${bot.userId}` : null,
        assetHome: null,
        checkoutPreview: offer ? `/api/commerce/offers/${offer.id}/checkout-preview` : null,
      },
    }
  }
}
