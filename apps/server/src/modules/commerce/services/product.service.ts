import { apiError } from '../../../lib/api-error'
import type { ProductDao, ProductMediaDao, SkuDao } from '../data/product.dao'

type EntitlementConfig = {
  resourceType?: string
  resourceId?: string
  capability?: string
  durationSeconds?: number | null
  renewalPeriodSeconds?: number | null
  repeatable?: boolean
  privilegeDescription?: string
}

export type EntitlementConfigInput = EntitlementConfig | EntitlementConfig[]

type DesktopPetPackProductInput = {
  type?: 'physical' | 'entitlement' | string | null
  tags?: string[] | null
  entitlementConfig?: EntitlementConfigInput | null
}

const DESKTOP_PET_PACK_TAGS = new Set(['desktop-pet-pack', 'desktop_pet_pack', '虾豆桌面宠物'])
const DESKTOP_PET_PACK_CAPABILITIES = new Set(['view', 'download'])

function firstEntitlementConfig(config?: EntitlementConfigInput | null) {
  if (Array.isArray(config)) return config[0] ?? null
  return config ?? null
}

function hasDesktopPetPackTag(tags?: string[] | null) {
  return Boolean(tags?.some((tag) => DESKTOP_PET_PACK_TAGS.has(tag)))
}

function assertDesktopPetPackProduct(input: DesktopPetPackProductInput) {
  if (!hasDesktopPetPackTag(input.tags)) return
  const config = firstEntitlementConfig(input.entitlementConfig)
  if (
    input.type !== 'entitlement' ||
    !config ||
    config.resourceType !== 'workspace_file' ||
    !config.resourceId ||
    !config.capability ||
    !DESKTOP_PET_PACK_CAPABILITIES.has(config.capability)
  ) {
    throw apiError('DESKTOP_PET_PACK_REQUIRES_WORKSPACE_FILE', 400)
  }
}

/**
 * ProductService — manages products (SPU), media, and SKUs.
 * Pure product catalog logic, no order / payment coupling.
 */
export class ProductService {
  constructor(
    private deps: {
      productDao: ProductDao
      productMediaDao: ProductMediaDao
      skuDao: SkuDao
    },
  ) {}

  /* ───────── Query ───────── */

  async getProducts(
    shopId: string,
    opts?: {
      status?: 'draft' | 'active' | 'archived'
      categoryId?: string
      keyword?: string
      tag?: string
      limit?: number
      offset?: number
    },
  ) {
    const page = await this.deps.productDao.findByShopId(shopId, opts)
    const media = await this.deps.productMediaDao.groupByProduct(page.items.map((row) => row.id))
    return {
      ...page,
      items: page.items.map((product) => ({ ...product, media: media.get(product.id) ?? [] })),
    }
  }

  async getProductById(id: string) {
    const product = await this.deps.productDao.findById(id)
    if (!product) throw apiError('PRODUCT_NOT_FOUND', 404)
    return product
  }

  async detailsFor(ids: string[]) {
    const [media, skus] = await Promise.all([
      this.deps.productMediaDao.groupByProduct(ids),
      this.deps.skuDao.groupByProduct(ids),
    ])
    return (id: string) => ({ media: media.get(id) ?? [], skus: skus.get(id) ?? [] })
  }

  /** Full product detail with media + SKUs */
  async getProductDetail(id: string) {
    const product = await this.getProductById(id)
    const [media, skuList] = await Promise.all([
      this.deps.productMediaDao.findByProductId(id),
      this.deps.skuDao.findByProductId(id),
    ])
    return { ...product, media, skus: skuList }
  }

  /* ───────── Mutation ───────── */

  async createProduct(
    shopId: string,
    data: {
      name: string
      slug: string
      type?: 'physical' | 'entitlement'
      billingMode?: 'one_time' | 'fixed_duration' | 'subscription'
      status?: 'draft' | 'active' | 'archived'
      description?: string
      summary?: string
      basePrice?: number
      specNames?: string[]
      tags?: string[]
      entitlementConfig?: EntitlementConfigInput
      categoryId?: string
      media?: Array<{ type?: string; url: string; thumbnailUrl?: string | null; position?: number }>
      skus?: Array<{
        specValues?: string[]
        price: number
        stock?: number
        imageUrl?: string | null
        skuCode?: string | null
      }>
    },
  ) {
    const { media, skus, ...productData } = data
    assertDesktopPetPackProduct(productData)
    const product = await this.deps.productDao.create({ shopId, ...productData })
    if (!product) throw new Error('Failed to create product')

    if (media?.length) {
      for (let i = 0; i < media.length; i++) {
        await this.deps.productMediaDao.create({
          productId: product.id,
          ...media[i]!,
          position: media[i]!.position ?? i,
        })
      }
    }

    if (skus?.length) {
      for (const s of skus) {
        await this.deps.skuDao.create({ productId: product.id, ...s })
      }
    }

    return this.getProductDetail(product.id)
  }

  async updateProductInShop(
    shopId: string,
    id: string,
    data: Parameters<ProductDao['updateByShopIdAndId']>[2] & {
      media?: Array<{ type?: string; url: string; thumbnailUrl?: string | null; position?: number }>
      skus?: Array<{
        id?: string
        specValues?: string[]
        price: number
        stock?: number
        imageUrl?: string | null
        skuCode?: string | null
        isActive?: boolean
      }>
    },
  ) {
    const product = await this.deps.productDao.findById(id)
    if (!product || product.shopId !== shopId) throw apiError('PRODUCT_NOT_FOUND', 404)
    const { media, skus, ...productData } = data
    assertDesktopPetPackProduct({
      type: productData.type ?? product.type,
      tags: productData.tags ?? product.tags,
      entitlementConfig:
        productData.entitlementConfig === undefined
          ? product.entitlementConfig
          : productData.entitlementConfig,
    })
    await this.deps.productDao.updateByShopIdAndId(shopId, id, productData)

    if (media !== undefined) {
      await this.deps.productMediaDao.deleteByProductId(id)
      for (let i = 0; i < media.length; i++) {
        await this.deps.productMediaDao.create({
          productId: id,
          ...media[i]!,
          position: media[i]!.position ?? i,
        })
      }
    }

    if (skus !== undefined) {
      const retainedSkuIds: string[] = []
      for (const s of skus) {
        if (s.id) {
          const existing = await this.deps.skuDao.findById(s.id)
          if (!existing || existing.productId !== id) {
            throw apiError('SKU_PRODUCT_MISMATCH', 400)
          }
          await this.deps.skuDao.update(s.id, {
            specValues: s.specValues,
            price: s.price,
            stock: s.stock,
            imageUrl: s.imageUrl,
            skuCode: s.skuCode,
            isActive: s.isActive ?? true,
          })
          retainedSkuIds.push(s.id)
          continue
        }

        const created = await this.deps.skuDao.create({
          productId: id,
          specValues: s.specValues,
          price: s.price,
          stock: s.stock,
          imageUrl: s.imageUrl,
          skuCode: s.skuCode,
          isActive: s.isActive ?? true,
        })
        if (created) retainedSkuIds.push(created.id)
      }
      await this.deps.skuDao.deactivateMissing(id, retainedSkuIds)
    }

    return this.getProductDetail(id)
  }
}
