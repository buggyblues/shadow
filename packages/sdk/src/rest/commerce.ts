import type {
  BusinessBuy,
  BusinessBuyMessageCard,
  BusinessShopOrder,
  BusinessCatalog,
  BusinessCatalogQuery,
  BusinessOrderList,
  BusinessBuyerOrderQuery,
  BusinessOrderQuery,
  BusinessOrderStatus,
  BusinessCreateReview,
  BusinessProductReview,
  BusinessProductReviewPage,
  BusinessPageQuery,
  BusinessTransactionPage,
  BusinessTransactionQuery,
  BusinessReviewRequest,
  BusinessReview,
  BusinessRefundProgressPage,
} from '../business'
import type {
  ShadowCartItem,
  ShadowCategory,
  ShadowCommerceCheckoutPreview,
  ShadowCommerceProductContext,
  ShadowCommerceProductPickerResponse,
  ShadowCommunityAssetDefinition,
  ShadowEntitlementPurchaseResult,
  ShadowOrder,
  ShadowPaidFileOpenResult,
  ShadowProduct,
  ShadowShop,
  ShadowWallet,
} from '../types'
import { RestTransport } from './transport'

function queryString(params?: object) {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params ?? {}))
    if (value != null) query.set(key, String(value))
  return query.size ? '?' + query : ''
}

export class CommerceMethods extends RestTransport {
  // ── Shop ──────────────────────────────────────────────────────────────

  async getShop(serverId: string): Promise<ShadowShop> {
    return this.request(`/api/servers/${serverId}/shop`)
  }

  async getMyShop(): Promise<ShadowShop> {
    return this.request('/api/me/shop')
  }

  async upsertMyShop(data: Partial<ShadowShop>): Promise<ShadowShop> {
    return this.request('/api/me/shop', {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async getUserShop(userId: string): Promise<ShadowShop> {
    return this.request(`/api/users/${userId}/shop`)
  }

  async getManagedUserShop(userId: string): Promise<ShadowShop> {
    return this.request(`/api/users/${userId}/shop/manage`)
  }

  async upsertManagedUserShop(userId: string, data: Partial<ShadowShop>): Promise<ShadowShop> {
    return this.request(`/api/users/${userId}/shop/manage`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async getShopById(shopId: string): Promise<ShadowShop> {
    return this.request(`/api/shops/${shopId}`)
  }

  async listProducts(shopId: string, params?: BusinessCatalogQuery): Promise<BusinessCatalog> {
    return this.request(`/api/shops/${shopId}/products${queryString(params)}`)
  }

  async getProduct(productId: string): Promise<ShadowProduct> {
    return this.request(`/api/products/${productId}`)
  }

  async getCommerceProductContext(productId: string): Promise<ShadowCommerceProductContext> {
    return this.request(`/api/commerce/products/${productId}/context`)
  }

  async createProduct(
    shopId: string,
    data: Partial<ShadowProduct> & Record<string, unknown>,
  ): Promise<ShadowProduct> {
    return this.request(`/api/shops/${shopId}/products`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async updateProduct(
    shopId: string,
    productId: string,
    data: Partial<ShadowProduct> & Record<string, unknown>,
  ): Promise<ShadowProduct> {
    return this.request(`/api/shops/${shopId}/products/${productId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    })
  }

  async archiveProduct(shopId: string, productId: string): Promise<{ ok: boolean }> {
    return this.request(`/api/shops/${shopId}/products/${productId}`, { method: 'DELETE' })
  }

  async buyProduct(
    shopId: string,
    productId: string,
    data: BusinessBuy,
  ): Promise<ShadowEntitlementPurchaseResult> {
    return this.request(`/api/shops/${shopId}/products/${productId}/purchase`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async purchaseCommerceOffer(
    offerId: string,
    data: BusinessBuy,
  ): Promise<ShadowEntitlementPurchaseResult> {
    return this.request(`/api/commerce/offers/${offerId}/purchase`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async getCommerceOfferCheckoutPreview(
    offerId: string,
    params?: { skuId?: string; viewerUserId?: string },
  ): Promise<ShadowCommerceCheckoutPreview> {
    const qs = new URLSearchParams()
    if (params?.skuId) qs.set('skuId', params.skuId)
    if (params?.viewerUserId) qs.set('viewerUserId', params.viewerUserId)
    const suffix = qs.toString() ? `?${qs}` : ''
    return this.request(`/api/commerce/offers/${offerId}/checkout-preview${suffix}`)
  }

  async createCommerceOffer(
    shopId: string,
    data: {
      productId: string
      allowedSurfaces?: Array<'channel' | 'dm'>
      priceOverride?: number | null
      sellerBotUserId?: string | null
      status?: 'draft' | 'active' | 'paused' | 'archived'
      metadata?: Record<string, unknown>
    },
  ): Promise<Record<string, unknown>> {
    return this.request(`/api/shops/${shopId}/offers`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async listCommerceOffers(
    shopId: string,
    params?: { keyword?: string; limit?: number },
  ): Promise<{ offers: Record<string, unknown>[] }> {
    const qs = new URLSearchParams()
    if (params?.keyword) qs.set('keyword', params.keyword)
    if (params?.limit) qs.set('limit', String(params.limit))
    return this.request(`/api/shops/${shopId}/offers?${qs}`)
  }

  async createCommerceDeliverable(
    shopId: string,
    offerId: string,
    data: {
      kind?: 'paid_file' | 'message' | 'external' | 'entitlement' | 'community_asset' | 'currency'
      resourceType?: string
      resourceId: string
      senderBotUserId?: string | null
      messageTemplateKey?: string | null
      metadata?: Record<string, unknown>
    },
  ): Promise<Record<string, unknown>> {
    return this.request(`/api/shops/${shopId}/offers/${offerId}/deliverables`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async listShopAssetDefinitions(
    shopId: string,
  ): Promise<{ assets: ShadowCommunityAssetDefinition[] }> {
    return this.request(`/api/shops/${shopId}/assets`)
  }

  async createShopAssetDefinition(
    shopId: string,
    data: Partial<ShadowCommunityAssetDefinition> & {
      assetType: ShadowCommunityAssetDefinition['assetType']
      name: string
    },
  ): Promise<ShadowCommunityAssetDefinition> {
    return this.request(`/api/shops/${shopId}/assets`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async updateShopAssetDefinition(
    shopId: string,
    assetDefinitionId: string,
    data: Partial<Omit<ShadowCommunityAssetDefinition, 'id' | 'assetType'>>,
  ): Promise<ShadowCommunityAssetDefinition> {
    return this.request(`/api/shops/${shopId}/assets/${assetDefinitionId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    })
  }

  async purchaseMessageCommerceCard(
    messageId: string,
    cardId: string,
    data: BusinessBuyMessageCard,
  ): Promise<ShadowEntitlementPurchaseResult> {
    return this.request(`/api/messages/${messageId}/commerce-cards/${cardId}/purchase`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async requestRefundReview(
    entitlementId: string,
    data: BusinessReviewRequest,
  ): Promise<BusinessReview> {
    return this.request(`/api/entitlements/${entitlementId}/refund-requests`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async refundRequests(
    entitlementId: string,
    params?: { limit?: number; offset?: number },
  ): Promise<BusinessRefundProgressPage> {
    const query = new URLSearchParams()
    if (params?.limit !== undefined) query.set('limit', String(params.limit))
    if (params?.offset !== undefined) query.set('offset', String(params.offset))
    return this.request(
      `/api/entitlements/${entitlementId}/refund-requests${query.size ? '?' + query : ''}`,
    )
  }

  async listCommerceProductCards(
    params: import('../business').BusinessCardQuery,
  ): Promise<ShadowCommerceProductPickerResponse> {
    const query = new URLSearchParams({ channelId: params.channelId })
    if (params.keyword) query.set('keyword', params.keyword)
    if (params.limit !== undefined) query.set('limit', String(params.limit))
    if (params.offset !== undefined) query.set('offset', String(params.offset))
    return this.request(`/api/commerce/product-picker?${query}`)
  }

  async openPaidFile(fileId: string): Promise<ShadowPaidFileOpenResult> {
    return this.request(`/api/paid-files/${fileId}/open`, { method: 'POST' })
  }

  async listShopEntitlements(
    shopId: string,
    params?: { limit?: number; offset?: number },
  ): Promise<Record<string, unknown>[]> {
    const qs = new URLSearchParams()
    if (params?.limit) qs.set('limit', String(params.limit))
    if (params?.offset) qs.set('offset', String(params.offset))
    return this.request(`/api/shops/${shopId}/entitlements?${qs}`)
  }

  async updateShop(
    serverId: string,
    data: Partial<{ name: string; description: string | null; isEnabled: boolean }>,
  ): Promise<ShadowShop> {
    return this.request(`/api/servers/${serverId}/shop`, {
      method: 'PUT',
      body: JSON.stringify(data),
    })
  }

  async listCategories(serverId: string): Promise<ShadowCategory[]> {
    return this.request(`/api/servers/${serverId}/shop/categories`)
  }

  async createCategory(
    serverId: string,
    data: { name: string; description?: string },
  ): Promise<ShadowCategory> {
    return this.request(`/api/servers/${serverId}/shop/categories`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async updateCategory(
    serverId: string,
    categoryId: string,
    data: Partial<{ name: string; description: string | null; position: number }>,
  ): Promise<ShadowCategory> {
    return this.request(`/api/servers/${serverId}/shop/categories/${categoryId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    })
  }

  async deleteCategory(serverId: string, categoryId: string): Promise<{ success: boolean }> {
    return this.request(`/api/servers/${serverId}/shop/categories/${categoryId}`, {
      method: 'DELETE',
    })
  }

  async getCart(serverId: string): Promise<ShadowCartItem[]> {
    return this.request(`/api/servers/${serverId}/shop/cart`)
  }

  async addToCart(
    serverId: string,
    data: { productId: string; quantity: number },
  ): Promise<ShadowCartItem> {
    return this.request(`/api/servers/${serverId}/shop/cart`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async updateCartItem(
    serverId: string,
    itemId: string,
    quantity: number,
  ): Promise<ShadowCartItem> {
    return this.request(`/api/servers/${serverId}/shop/cart/${itemId}`, {
      method: 'PUT',
      body: JSON.stringify({ quantity }),
    })
  }

  async removeCartItem(serverId: string, itemId: string): Promise<{ success: boolean }> {
    return this.request(`/api/servers/${serverId}/shop/cart/${itemId}`, { method: 'DELETE' })
  }

  async placeOrder(shopId: string, data: BusinessShopOrder): Promise<ShadowOrder> {
    return this.request(`/api/shops/${shopId}/orders`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async listOrders(params?: BusinessBuyerOrderQuery): Promise<BusinessOrderList> {
    return this.request(`/api/orders${queryString(params)}`)
  }

  async listShopOrders(shopId: string, params?: BusinessOrderQuery): Promise<BusinessOrderList> {
    return this.request(`/api/shops/${shopId}/orders${queryString(params)}`)
  }

  async getOrder(orderId: string): Promise<ShadowOrder> {
    return this.request(`/api/orders/${orderId}`)
  }

  async updateOrderStatus(
    shopId: string,
    orderId: string,
    data: BusinessOrderStatus,
  ): Promise<ShadowOrder> {
    return this.request(`/api/shops/${shopId}/orders/${orderId}/status`, {
      method: 'PUT',
      body: JSON.stringify(data),
    })
  }

  async cancelOrder(orderId: string): Promise<ShadowOrder> {
    return this.request(`/api/orders/${orderId}/cancel`, { method: 'POST' })
  }

  async completeOrder(orderId: string): Promise<ShadowOrder> {
    return this.request(`/api/orders/${orderId}/complete`, { method: 'POST' })
  }

  async listProductReviews(
    productId: string,
    params?: BusinessPageQuery,
  ): Promise<BusinessProductReviewPage> {
    return this.request(`/api/products/${productId}/reviews${queryString(params)}`)
  }

  async listOrderReviews(orderId: string): Promise<BusinessProductReview[]> {
    return this.request(`/api/orders/${orderId}/reviews`)
  }

  async createReview(orderId: string, data: BusinessCreateReview): Promise<BusinessProductReview> {
    return this.request(`/api/orders/${orderId}/reviews`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async replyToReview(
    shopId: string,
    reviewId: string,
    data: { reply: string },
  ): Promise<BusinessProductReview> {
    return this.request(`/api/shops/${shopId}/reviews/${reviewId}/reply`, {
      method: 'PUT',
      body: JSON.stringify(data),
    })
  }

  async getWallet(): Promise<ShadowWallet> {
    return this.request('/api/wallet')
  }

  async getWalletTransactions(params?: BusinessTransactionQuery): Promise<BusinessTransactionPage> {
    return this.request(`/api/wallet/transactions${queryString(params)}`)
  }
}
