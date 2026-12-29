import type {
  BusinessCartItem,
  BusinessCreateReview,
  BusinessProductReview,
  BusinessBuyMessageCard,
  BusinessOrderStatus,
  BusinessShopOrder,
} from '@shadowob/sdk/platform'
import type { Product, Shop, ProductMediaItem, SkuItem } from '../components/shop/shop-page'
import type { CommercePurchaseOrder } from './commerce-delivery'
import { fetchApi } from './api'
import { allItems, queryPath } from './api-pages'
import { commerceCommand } from './commerce-command'
import { queryClient } from './query-client'

const part = encodeURIComponent
export async function spaceShopId(serverId: string) {
  const shop = await queryClient.fetchQuery({
    queryKey: ['shop', serverId],
    queryFn: () => fetchApi<Shop>(`/api/servers/${part(serverId)}/shop`),
    staleTime: 30000,
  })
  if (!shop?.id) throw Error('SHOP_NOT_FOUND')
  return shop.id
}
type ProductsFilter = { categoryId?: string | null; keyword?: string; status?: 'all' | 'active' }
export const shopProducts = (shopId: string, filter: ProductsFilter = {}, signal?: AbortSignal) =>
  allItems<Product>(`/api/shops/${part(shopId)}/products`, filter, signal)
export async function spaceProducts(
  serverId: string,
  filter?: ProductsFilter,
  signal?: AbortSignal,
) {
  return shopProducts(await spaceShopId(serverId), filter, signal)
}
export async function spaceProduct(serverId: string, productId: string) {
  const [shopId, product] = await Promise.all([
    spaceShopId(serverId),
    fetchApi<Product & { media: ProductMediaItem[]; skus: SkuItem[] }>(
      `/api/products/${part(productId)}`,
    ),
  ])
  if (product.shopId !== shopId) throw Error('PRODUCT_NOT_FOUND')
  return product
}
export const productReviews = (id: string, signal?: AbortSignal) =>
  allItems<BusinessProductReview>(`/api/products/${part(id)}/reviews`, {}, signal)
export const writeProduct = (shopId: string, body: object, productId?: string) =>
  commerceCommand<Product>(
    `/api/shops/${part(shopId)}/products` + (productId ? '/' + part(productId) : ''),
    body,
    productId ? 'PUT' : 'POST',
  )
export const removeProduct = (shopId: string, id: string) =>
  fetchApi(`/api/shops/${part(shopId)}/products/${part(id)}`, { method: 'DELETE' })

export async function spaceOrders<T>(
  serverId: string,
  role: 'buyer' | 'merchant',
  status?: string | null,
  signal?: AbortSignal,
) {
  const shopId = await spaceShopId(serverId)
  return role === 'buyer'
    ? allItems<T>('/api/orders', { shopId, status }, signal)
    : allItems<T>(`/api/shops/${part(shopId)}/orders`, { status }, signal)
}
export async function updateOrder(serverId: string, orderId: string, body: BusinessOrderStatus) {
  const shopId = await spaceShopId(serverId)
  return fetchApi(`/api/shops/${part(shopId)}/orders/${part(orderId)}/status`, {
    method: 'PUT',
    body: JSON.stringify(body),
  })
}
export const buyerAction = (id: string, action: 'complete' | 'cancel') =>
  fetchApi(`/api/orders/${part(id)}/${action}`, { method: 'POST' })
export const orderReviews = <T>(orderId: string) =>
  fetchApi<T[]>(`/api/orders/${part(orderId)}/reviews`)
export const writeReview = (orderId: string, body: BusinessCreateReview) =>
  fetchApi(`/api/orders/${part(orderId)}/reviews`, { method: 'POST', body: JSON.stringify(body) })

export type Checkout = { shopId: string; items: BusinessCartItem[]; expectedAmount: number }
export function checkout({ shopId, items, expectedAmount }: Checkout) {
  const body: Omit<BusinessShopOrder, 'idempotencyKey'> = { items, expectedAmount }
  return commerceCommand<CommercePurchaseOrder>(`/api/shops/${part(shopId)}/orders`, body)
}
export function checkoutCart(
  lines: Array<{
    shopId: string
    productId: string
    skuId?: string | null
    quantity: number
    unitPrice: number
  }>,
) {
  const shopId = lines[0]?.shopId
  if (!shopId || lines.some((line) => line.shopId !== shopId)) throw Error('CART_SHOP_MISMATCH')
  const items = lines.map(({ productId, quantity, skuId }) => ({
    productId,
    quantity,
    skuId: skuId ?? undefined,
  }))
  const expectedAmount = lines.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0)
  return checkout({ shopId, items, expectedAmount })
}
export const changeQuantity = (serverId: string, itemId: string, quantity: number) =>
  fetchApi(`/api/servers/${part(serverId)}/shop/cart/${part(itemId)}`, {
    method: 'PUT',
    body: JSON.stringify({ quantity }),
  })
export const buyCard = <T>(
  messageId: string,
  cardId: string,
  body: Omit<BusinessBuyMessageCard, 'idempotencyKey'>,
) =>
  commerceCommand<T>(
    `/api/messages/${part(messageId)}/commerce-cards/${part(cardId)}/purchase`,
    body,
  )
export const buyProduct = <T>(product: Pick<Product, 'shopId' | 'id' | 'basePrice'>) =>
  commerceCommand<T>(`/api/shops/${part(product.shopId)}/products/${part(product.id)}/purchase`, {
    expectedAmount: product.basePrice,
  })
export const walletHistory = <T>(direction: string, limit: number, offset: number) =>
  fetchApi<{ items: T[]; total: number; nextOffset: number | null }>(
    queryPath('/api/wallet/transactions', { audience: 'consumer', direction, limit, offset }),
  )
