import { RefundQueueService } from './services/refund-queue.service'
import { DeliveryOperationsService } from './services/delivery-operations.service'
import { DeliveryPolicyService } from './services/delivery-policy.service'
import { CatalogService } from './services/catalog.service'
import { asClass } from 'awilix'
import { ShopUseCase } from './usecases/shop.usecase'
import { ShopSupport } from './services/shop-support.service'
import { ShopDao } from './data/shop.dao'
import { ProductDao } from './data/product.dao'
import { ProductCategoryDao } from './data/product-category.dao'
import { ProductMediaDao } from './data/product.dao'
import { SkuDao } from './data/product.dao'
import { OrderDao } from './data/order.dao'
import { EntitlementDao } from './data/entitlement.dao'
import { CartDao } from './data/cart.dao'
import { CommerceCardService } from './services/commerce-card.service'
import { CommerceCheckoutService } from './services/commerce-checkout.service'
import { CommerceOfferService } from './services/commerce-offer.service'
import { CommerceFulfillmentService } from './services/commerce-fulfillment.service'
import { ShopService } from './services/shop.service'
import { ShopScopeService } from './services/shop-scope.service'
import { ProductService } from './services/product.service'
import { CartService } from './services/cart.service'
import { OrderService } from './order-lifecycle'
import { ReviewService } from './services/review.service'
import { EntitlementService } from './services/entitlement.service'
import { EntitlementAccessService } from './services/entitlement-access.service'
import { EntitlementProvisionerService } from './services/entitlement-provisioner.service'
import { EntitlementPurchaseService } from './services/entitlement-purchase.service'
import { EntitlementRenewalService } from './services/entitlement-renewal.service'
import { EntitlementCancellationService } from './services/entitlement-cancellation.service'
import { PaidFileService } from './services/paid-file.service'

export function commerceServices() {
  return {
    refundQueueService: asClass(RefundQueueService).singleton(),
    deliveryOperationsService: asClass(DeliveryOperationsService).singleton(),
    deliveryPolicyService: asClass(DeliveryPolicyService).singleton(),
    catalogService: asClass(CatalogService).singleton(),
    shopUseCase: asClass(ShopUseCase).singleton(),
    shopSupport: asClass(ShopSupport).singleton(),
    shopDao: asClass(ShopDao).singleton(),
    productDao: asClass(ProductDao).singleton(),
    productCategoryDao: asClass(ProductCategoryDao).singleton(),
    productMediaDao: asClass(ProductMediaDao).singleton(),
    skuDao: asClass(SkuDao).singleton(),
    orderDao: asClass(OrderDao).singleton(),
    entitlementDao: asClass(EntitlementDao).singleton(),
    cartDao: asClass(CartDao).singleton(),
    commerceCardService: asClass(CommerceCardService).singleton(),
    commerceCheckoutService: asClass(CommerceCheckoutService).singleton(),
    commerceOfferService: asClass(CommerceOfferService).singleton(),
    commerceFulfillmentService: asClass(CommerceFulfillmentService).singleton(),
    shopService: asClass(ShopService).singleton(),
    shopScopeService: asClass(ShopScopeService).singleton(),
    productService: asClass(ProductService).singleton(),
    cartService: asClass(CartService).singleton(),
    orderService: asClass(OrderService).singleton(),
    reviewService: asClass(ReviewService).singleton(),
    entitlementService: asClass(EntitlementService).singleton(),
    entitlementAccessService: asClass(EntitlementAccessService).singleton(),
    entitlementProvisionerService: asClass(EntitlementProvisionerService).singleton(),
    entitlementPurchaseService: asClass(EntitlementPurchaseService).singleton(),
    entitlementRenewalService: asClass(EntitlementRenewalService).singleton(),
    entitlementCancellationService: asClass(EntitlementCancellationService).singleton(),
    paidFileService: asClass(PaidFileService).singleton(),
  }
}
