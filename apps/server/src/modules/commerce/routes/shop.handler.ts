import { registerMerchantRoutes } from '../merchant'
import { Hono } from 'hono'
import type { AppContainer } from '../../../bootstrap/services'
import { authMiddleware } from '../../../middleware/auth.middleware'
import { registerShopStorefront } from '../storefront'
import { registerShopProducts } from '../products'
import { registerShopProductPicker } from '../product-picker'
import { registerShopCheckout } from '../checkout'
import { registerShopOffers } from '../offers'
import { registerShopEntitlements } from '../entitlements'
import { registerShopOrders } from '../orders'
import { registerShopRefundReview } from '../refund-review'
import { registerShopServerStore } from '../server-store'
import { registerShopCart } from '../cart'
import { registerShopReviews } from '../reviews'
import { registerShopWallet } from '../wallet'
import { registerShopSupport } from '../support'
export function createShopHandler(container: AppContainer) {
  const h = new Hono()

  h.use('*', authMiddleware)
  registerShopStorefront(h, container)
  registerShopProducts(h, container)
  registerShopProductPicker(h, container)
  registerShopCheckout(h, container)
  registerShopOffers(h, container)
  registerShopEntitlements(h, container)
  registerShopOrders(h, container)
  registerMerchantRoutes(h, container)
  registerShopRefundReview(h, container)
  registerShopServerStore(h, container)
  registerShopCart(h, container)
  registerShopReviews(h, container)
  registerShopWallet(h, container)
  registerShopSupport(h, container)
  return h
}
