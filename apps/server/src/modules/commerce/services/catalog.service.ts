import { and, eq } from 'drizzle-orm'
import type { z } from 'zod'
import type { Database, DatabaseTransaction } from '../../../db'
import { productCategories, products } from '../../../db/schema'
import { apiError } from '../../../lib/api-error'
import { type Actor, actorUserId } from '../../../security/actor'
import type { EconomyAuditService } from '../../billing/services/economy-audit.service'
import type { EconomyIdempotencyService } from '../../billing/services/economy-idempotency.service'
import { ProductDao, ProductMediaDao, SkuDao } from '../data/product.dao'
import { syncDefaultOffer } from '../default-offer'
import { requireGrantIssuer, requireShopFiles } from '../grant-policy'
import { lockMerchant } from '../merchant-policy'
import { requireShopImages } from '../shop-images'
import type { createProductSchema, updateProductSchema } from '../validation/shop.schema'
import { resolveProductEntitlementResource } from './entitlement-resource'
import { ProductService } from './product.service'

type Create = z.infer<typeof createProductSchema>
type Update = z.infer<typeof updateProductSchema>
type Detail = Awaited<ReturnType<ProductService['getProductDetail']>>

function catalog(tx: DatabaseTransaction) {
  return new ProductService({
    productDao: new ProductDao({ db: tx }),
    productMediaDao: new ProductMediaDao({ db: tx }),
    skuDao: new SkuDao({ db: tx }),
  })
}

async function validateListing(tx: DatabaseTransaction, product: Detail) {
  await requireShopImages(tx, product.shopId, product.media)
  const delivery = product.entitlementConfig
  if (delivery && !Array.isArray(delivery) && delivery.skuFiles) {
    if (product.type !== 'entitlement' || delivery.resourceType !== 'shop_file')
      throw apiError('PRODUCT_SKU_SPEC_MISMATCH', 400)
    const counts = new Map<string, number>()
    for (const { skuCode, isActive } of product.skus) {
      if (isActive && skuCode) counts.set(skuCode, (counts.get(skuCode) ?? 0) + 1)
    }
    if (delivery.skuFiles.some((file) => counts.get(file.skuCode) !== 1))
      throw apiError('PRODUCT_SKU_SPEC_MISMATCH', 400)
    await requireShopFiles(
      tx,
      product.shopId,
      delivery.skuFiles.map((file) => file.resourceId),
    )
  }
  if (product.status === 'archived') return
  if (product.categoryId) {
    const [category] = await tx
      .select({ id: productCategories.id })
      .from(productCategories)
      .where(
        and(
          eq(productCategories.id, product.categoryId),
          eq(productCategories.shopId, product.shopId),
        ),
      )
      .for('share')
    if (!category) throw apiError('PRODUCT_CATEGORY_MISMATCH', 400)
  }
  if (product.status !== 'active') return
  const active = product.skus.filter((item) => item.isActive)
  if (product.skus.length && !active.length) throw apiError('PRODUCT_ACTIVE_SKU_REQUIRED', 400)
  if (
    product.specNames?.length &&
    (!active.length || active.some((item) => item.specValues?.length !== product.specNames?.length))
  )
    throw apiError('PRODUCT_SKU_SPEC_MISMATCH', 400)
  if (active.length ? active.some((item) => item.price <= 0) : product.basePrice <= 0)
    throw apiError('CHECKOUT_PRICE_INVALID', 400)
  if (product.type !== 'entitlement') {
    if (product.billingMode !== 'one_time') throw apiError('PRODUCT_BILLING_MODE_INVALID', 400)
    return
  }
  const configs = Array.isArray(product.entitlementConfig)
    ? product.entitlementConfig
    : [product.entitlementConfig]
  if (!configs.length) throw apiError('ENTITLEMENT_PRODUCT_CONFIG_MISSING', 400)
  if (product.billingMode === 'subscription' && configs.length !== 1)
    throw apiError('SUBSCRIPTION_REQUIRES_SINGLE_GRANT', 400)
  for (const config of configs) {
    const resource = resolveProductEntitlementResource(product, config)
    if (!resource) throw apiError('ENTITLEMENT_PRODUCT_CONFIG_MISSING', 400)
    if (resource.resourceType === 'shop_file' && resource.capability !== 'download')
      throw apiError('SHOP_FILE_DOWNLOAD_REQUIRED', 400)
    if (
      product.billingMode !== 'one_time' &&
      !(resource.config.durationSeconds || resource.config.renewalPeriodSeconds)
    )
      throw apiError('PRODUCT_DURATION_REQUIRED', 400)
    if (product.billingMode === 'subscription' && resource.resourceType === 'service')
      throw apiError('SUBSCRIPTION_REQUIRES_INSTANT_DELIVERY', 400)
    await requireGrantIssuer(tx, product.shopId, resource)
  }
}

export class CatalogService {
  constructor(
    private deps: {
      db: Database
      economyAuditService: EconomyAuditService
      economyIdempotencyService: EconomyIdempotencyService
    },
  ) {}

  async write(
    actor: Actor,
    shopId: string,
    change: { kind: 'create'; body: Create } | { kind: 'update'; productId: string; body: Update },
  ) {
    const userId = actorUserId(actor)
    const action = 'catalog.' + change.kind
    const key = change.body.idempotencyKey
    const productId = change.kind === 'update' ? change.productId : undefined
    return this.deps.db.transaction(async (tx) => {
      const service = catalog(tx)
      await lockMerchant(tx, actor, shopId)
      async function save() {
        const {
          globalPublic,
          idempotencyKey: _key,
          expectedUpdatedAt,
          ...data
        } = change.body as Update
        const ids = data.skus?.flatMap((item) => (item.id ? [item.id] : [])) ?? []
        if (ids.length !== new Set(ids).size || (!productId && ids.length))
          throw apiError('INVALID_SKU_IDS', 400)
        if (productId) {
          const [locked] = await tx
            .select()
            .from(products)
            .where(and(eq(products.id, productId), eq(products.shopId, shopId)))
            .for('update')
          if (!locked) throw apiError('PRODUCT_NOT_FOUND', 404)
          if (expectedUpdatedAt && locked.updatedAt.getTime() !== Date.parse(expectedUpdatedAt))
            throw apiError('PRODUCT_CHANGED', 409)
          if (data.skus?.some((s) => s.expectedStock !== undefined)) {
            const before = await service.getProductDetail(productId)
            for (const sku of data.skus) {
              if (
                sku.expectedStock !== undefined &&
                before.skus.find((s) => s.id === sku.id)?.stock !== sku.expectedStock
              )
                throw apiError('PRODUCT_STOCK_CHANGED', 409)
            }
          }
        }
        const product = productId
          ? await service.updateProductInShop(shopId, productId, data)
          : await service.createProduct(shopId, data as Create)
        await validateListing(tx, product)
        const offer = await syncDefaultOffer(
          tx,
          product.id,
          globalPublic,
          change.kind === 'create' || data.status === 'active',
        )
        return { id: product.id, offerId: offer.id, status: product.status }
      }
      const work = async () => {
        const saved = await save()
        await this.deps.economyAuditService.record(
          {
            actor,
            action,
            idempotencyKey: key,
            resource: { kind: 'product', id: saved.id },
            scope: { kind: 'shop', id: shopId },
            request: change,
            result: 'succeeded',
            metadata: { offerId: saved.offerId, status: saved.status },
          },
          tx,
        )
        return saved.id
      }
      const id = key
        ? await this.deps.economyIdempotencyService.once(
            tx,
            {
              actorUserId: userId,
              action,
              key,
              request: { shopId, productId, body: change.body },
            },
            work,
          )
        : await work()
      const product = await service.getProductDetail(id)
      if (product.shopId !== shopId) throw apiError('PRODUCT_NOT_FOUND', 404)
      return product
    })
  }
}
