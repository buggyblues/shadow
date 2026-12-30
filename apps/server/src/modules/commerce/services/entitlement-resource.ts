export type ProductEntitlementResourceConfig = {
  resourceType?: string | null
  resourceId?: string | null
  capability?: string | null
  durationSeconds?: number | null
  renewalPeriodSeconds?: number | null
  repeatable?: boolean
  privilegeDescription?: string
  skuFiles?: Array<{ skuCode: string; resourceId: string; privilegeDescription?: string }>
}

export type ProductWithEntitlementConfig = {
  id: string
  entitlementConfig?: unknown
}

function asNonEmptyString(value: unknown, fallback: string) {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback
}

export function firstProductEntitlementConfig(product: ProductWithEntitlementConfig) {
  const config = Array.isArray(product.entitlementConfig)
    ? product.entitlementConfig[0]
    : product.entitlementConfig
  if (!config || typeof config !== 'object') return null
  return config as ProductEntitlementResourceConfig
}

export function resolveProductEntitlementResource(
  product: ProductWithEntitlementConfig,
  config = firstProductEntitlementConfig(product),
  skuCode?: string | null,
) {
  if (!config) return null
  // A code is read from the selected catalog row, never accepted from a buyer.
  const file =
    config.resourceType === 'shop_file' && skuCode
      ? config.skuFiles?.find((candidate) => candidate.skuCode === skuCode)
      : undefined
  if (file)
    config = {
      ...config,
      resourceId: file.resourceId,
      privilegeDescription: file.privilegeDescription ?? config.privilegeDescription,
    }
  return {
    config,
    resourceType: asNonEmptyString(config.resourceType, 'service'),
    resourceId: asNonEmptyString(config.resourceId, product.id),
    capability: asNonEmptyString(config.capability, 'use'),
  }
}

function entitlementConfigs(product: { entitlementConfig?: unknown }) {
  if (Array.isArray(product.entitlementConfig)) return product.entitlementConfig
  return product.entitlementConfig ? [product.entitlementConfig] : []
}

export function productAllowsRepeatPurchase(product: {
  type?: string
  billingMode?: string
  entitlementConfig?: unknown
}) {
  if (product.type !== 'entitlement') return true
  if (product.billingMode === 'subscription') return false
  const configs = entitlementConfigs(product)
  return (
    configs.length === 0 ||
    configs.every((config) => {
      if (!config || typeof config !== 'object') return true
      return (config as { repeatable?: boolean }).repeatable !== false
    })
  )
}
