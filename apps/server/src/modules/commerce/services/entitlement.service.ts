import type { EntitlementDao } from '../data/entitlement.dao'
import { apiError } from '../../../lib/api-error'

/**
 * EntitlementService — manages purchased resource capabilities.
 * Linked to orders and products for traceability.
 */
export class EntitlementService {
  constructor(private deps: { entitlementDao: EntitlementDao }) {}

  async getUserEntitlements(userId: string, serverId: string) {
    return this.deps.entitlementDao.findActiveByUser(userId, serverId)
  }

  async getAllUserEntitlements(userId: string) {
    return this.deps.entitlementDao.findByUserWithDetails(userId)
  }

  async getEntitlementDetail(id: string) {
    const entitlement = await this.deps.entitlementDao.findByIdWithDetails(id)
    if (!entitlement) throw apiError('ENTITLEMENT_NOT_FOUND', 404)
    return entitlement
  }

  async getEntitlementDetailByOrder(orderId: string) {
    const entitlement = await this.deps.entitlementDao.findFirstByOrderIdWithDetails(orderId)
    if (!entitlement) throw apiError('ENTITLEMENT_NOT_FOUND', 404)
    return entitlement
  }

  async getShopEntitlements(shopId: string, opts?: { limit?: number; offset?: number }) {
    return this.deps.entitlementDao.findByShop(shopId, opts)
  }

  async getEntitlement(id: string) {
    const entitlement = await this.deps.entitlementDao.findById(id)
    if (!entitlement) throw apiError('ENTITLEMENT_NOT_FOUND', 404)
    return entitlement
  }

  async listPeriods(id: string, limit: number, offset: number) {
    return this.deps.entitlementDao.listPeriods(id, limit, offset)
  }

  async getDueRenewals(now = new Date(), limit = 100) {
    return this.deps.entitlementDao.findDueRenewals(now, limit)
  }
}
