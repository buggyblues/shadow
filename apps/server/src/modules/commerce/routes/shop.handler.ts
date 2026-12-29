import { Hono } from 'hono'
import type { AppContainer } from '../../../bootstrap/services'
import { authMiddleware } from '../../../middleware/auth.middleware'
import { registerShopCart } from '../cart'
import { registerShopCheckout } from '../checkout'
import { registerShopEntitlements } from '../entitlements'
import { registerMerchantRoutes } from '../merchant'
import { registerShopOffers } from '../offers'
import { registerShopOrders } from '../orders'
import { registerShopProductPicker } from '../product-picker'
import { registerShopProducts } from '../products'
import { registerShopRefundReview } from '../refund-review'
import { registerShopReviews } from '../reviews'
import { registerShopServerStore } from '../server-store'
import { registerShopFiles } from '../shop-files'
import { registerShopStorefront } from '../storefront'
import { registerShopSupport } from '../support'
import { registerShopWallet } from '../wallet'
export function createShopHandler(container: AppContainer) {
  const h = new Hono()

  h.use('*', authMiddleware)
  registerShopStorefront(h, container)
  registerShopProducts(h, container)
  registerShopFiles(h, container)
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
