import type { entitlements, products, shops } from '../../../db/schema'
import { apiError } from '../../../lib/api-error'
import type { EntitlementDao } from '../data/entitlement.dao'
import { grantStatus, requireGrantIssuer } from '../grant-policy'
import { resolveProductEntitlementResource } from './entitlement-resource'

type EntitlementRecord = typeof entitlements.$inferSelect
type ProductRecord = typeof products.$inferSelect
type ShopRecord = typeof shops.$inferSelect

type ProvisioningStatus = 'provisioned' | 'failed'

export interface EntitlementProvisioningState {
  status: ProvisioningStatus
  code: string
  provisionedAt?: string
  checkedAt?: string
  resourceType?: string | null
  resourceId?: string | null
  capability?: string | null
}

export class EntitlementProvisionerService {
  constructor(
    private deps: {
      entitlementDao: EntitlementDao
    },
  ) {}

  async validateProductConfig(
    input: { product: ProductRecord; shop: ShopRecord; skuCode?: string | null },
    tx: Parameters<typeof requireGrantIssuer>[0],
  ) {
    const resource = resolveProductEntitlementResource(input.product, undefined, input.skuCode)
    if (!resource) {
      throw apiError('ENTITLEMENT_PRODUCT_CONFIG_MISSING', 400)
    }

    await requireGrantIssuer(tx, input.shop.id, resource)
    return {
      serverId: input.shop.serverId ?? null,
      resourceType: resource.resourceType,
      resourceId: resource.resourceId,
      capability: resource.capability,
    }
  }

  async provision(entitlementId: string) {
    const entitlement = await this.deps.entitlementDao.findIssuedGrant(entitlementId)
    if (!entitlement) throw apiError('ENTITLEMENT_NOT_FOUND', 404)
    const provisioning = await this.computeProvisioning(entitlement)
    return this.updateProvisioning(entitlement, provisioning)
  }

  async verify(entitlementId: string) {
    const entitlement = await this.deps.entitlementDao.findIssuedGrant(entitlementId)
    if (!entitlement) throw apiError('ENTITLEMENT_NOT_FOUND', 404)
    const provisioning = await this.computeProvisioning(entitlement)
    return {
      active: provisioning.status === 'provisioned',
      entitlement,
      provisioning,
    }
  }

  private async computeProvisioning(
    entitlement: EntitlementRecord,
  ): Promise<EntitlementProvisioningState> {
    const now = new Date().toISOString()
    if (grantStatus(entitlement) !== 'active') {
      return {
        status: 'failed',
        code: 'ENTITLEMENT_NOT_ACTIVE',
        checkedAt: now,
        resourceType: entitlement.resourceType,
        resourceId: entitlement.resourceId,
        capability: entitlement.capability,
      }
    }

    return {
      status: 'provisioned',
      code: 'RESOURCE_ENTITLEMENT_RECORDED',
      provisionedAt: now,
      checkedAt: now,
      resourceType: entitlement.resourceType,
      resourceId: entitlement.resourceId,
      capability: entitlement.capability,
    }
  }

  private async updateProvisioning(
    entitlement: EntitlementRecord,
    provisioning: EntitlementProvisioningState,
  ) {
    const updated = await this.deps.entitlementDao.recordProvisioning(
      entitlement.id,
      provisioning,
      provisioning.status === 'provisioned',
    )
    if (!updated) return this.verify(entitlement.id)
    return { active: grantStatus(updated) === 'active', entitlement: updated, provisioning }
  }
}
