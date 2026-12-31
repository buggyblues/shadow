import type { CartDao } from '../data/cart.dao'
import type { ProductDao, SkuDao } from '../data/product.dao'

/**
 * CartService — manages shopping cart per user per shop.
 * Enriches cart items with product/sku info for display.
 */
export class CartService {
  constructor(
    private deps: {
      cartDao: CartDao
      productDao: ProductDao
      skuDao: SkuDao
    },
  ) {}

  async getCart(userId: string, shopId: string) {
    const items = await this.deps.cartDao.forShop(userId, shopId)
    return items.map(({ line, product, sku, cover }) => ({
      ...line,
      product,
      sku,
      imageUrl: sku?.imageUrl || cover || null,
      unitPrice: sku?.price ?? product.basePrice,
    }))
  }

  async addToCart(userId: string, shopId: string, productId: string, skuId?: string, quantity = 1) {
    // Validate product exists and is active
    const product = await this.deps.productDao.findById(productId)
    if (!product || product.status !== 'active') {
      throw Object.assign(new Error('Product is not available'), { status: 400 })
    }
    if (product.shopId !== shopId) {
      throw Object.assign(new Error('Product does not belong to this shop'), { status: 400 })
    }
    if (skuId) {
      const sku = await this.deps.skuDao.findById(skuId)
      if (!sku || !sku.isActive) {
        throw Object.assign(new Error('SKU is not available'), { status: 400 })
      }
      if (sku.productId !== productId) {
        throw Object.assign(new Error('SKU does not belong to this product'), { status: 400 })
      }
    }
    return this.deps.cartDao.upsert({ userId, shopId, productId, skuId, quantity })
  }

  async updateCartItemQuantity(itemId: string, userId: string, shopId: string, quantity: number) {
    return this.deps.cartDao.updateQuantity(itemId, userId, shopId, quantity)
  }

  async clearCart(userId: string, shopId: string) {
    return this.deps.cartDao.clearByShop(userId, shopId)
  }
}
