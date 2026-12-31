import type { BusinessPaymentDetail } from '../business'
import type {
  ShadowCommunityAsset,
  ShadowCommunityAssetGrant,
  ShadowEconomyGift,
  ShadowEconomyTip,
  ShadowEntitlement,
  ShadowEntitlementProvisioning,
  ShadowOAuthCommerceEntitlementAccess,
  ShadowOAuthCommerceEntitlementRedeemInput,
  ShadowOAuthCommerceEntitlementRedeemResult,
  ShadowPaymentOrder,
  ShadowRechargeConfig,
  ShadowRechargeHistory,
  ShadowRechargeIntent,
  ShadowSettlementLine,
} from '../types'
import { RestTransport } from './transport'

export class BillingMethods extends RestTransport {
  // ── Community Economy ────────────────────────────────────────────────

  async listCommunityAssets(): Promise<{ assets: ShadowCommunityAsset[] }> {
    return this.request('/api/economy/assets')
  }

  async getCommunityAsset(grantId: string): Promise<ShadowCommunityAsset> {
    return this.request(`/api/economy/assets/${grantId}`)
  }

  async consumeCommunityAsset(
    grantId: string,
    data: { idempotencyKey: string },
  ): Promise<{ grant: ShadowCommunityAssetGrant }> {
    return this.request(`/api/economy/assets/${grantId}/consume`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async lockCommunityAsset(
    grantId: string,
    data: { idempotencyKey: string },
  ): Promise<{ grant: ShadowCommunityAssetGrant }> {
    return this.request(`/api/economy/assets/${grantId}/lock`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async unlockCommunityAsset(
    grantId: string,
    data: { idempotencyKey: string },
  ): Promise<{ grant: ShadowCommunityAssetGrant }> {
    return this.request(`/api/economy/assets/${grantId}/unlock`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async revokeCommunityAsset(
    grantId: string,
    data: { idempotencyKey: string; reason?: string },
  ): Promise<{ grant: ShadowCommunityAssetGrant }> {
    return this.request(`/api/economy/assets/${grantId}/revoke`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async sendTip(data: {
    recipientUserId: string
    amount: number
    message?: string
    context?: { kind: string; id: string }
    idempotencyKey: string
  }): Promise<{ tip: ShadowEconomyTip }> {
    return this.request('/api/economy/tips', {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async listTips(): Promise<{ tips: ShadowEconomyTip[] }> {
    return this.request('/api/economy/tips')
  }

  async sendGift(data: {
    recipientUserId: string
    assets?: Array<{ assetGrantId: string; quantity?: number }>
    currencies?: Array<{ currencyCode: 'shrimp_coin'; amount: number }>
    message?: string
    idempotencyKey: string
  }): Promise<{ gift: ShadowEconomyGift }> {
    return this.request('/api/economy/gifts', {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async listGifts(): Promise<{ gifts: ShadowEconomyGift[] }> {
    return this.request('/api/economy/gifts')
  }

  async listSettlements(params?: {
    limit?: number
    offset?: number
  }): Promise<{ settlements: ShadowSettlementLine[] }> {
    const qs = new URLSearchParams()
    if (params?.limit != null) qs.set('limit', String(params.limit))
    if (params?.offset != null) qs.set('offset', String(params.offset))
    const suffix = qs.toString() ? `?${qs}` : ''
    return this.request(`/api/economy/settlements${suffix}`)
  }

  async settleAvailableSettlements(): Promise<{ settlements: ShadowSettlementLine[] }> {
    return this.request('/api/economy/settlements/settle', { method: 'POST' })
  }

  // ── Recharge (Stripe) ───────────────────────────────────────────────

  async getRechargeConfig(): Promise<ShadowRechargeConfig> {
    return this.request('/api/v1/recharge/config')
  }

  async createRechargeIntent(params: {
    tier: '1000' | '3000' | '5000' | 'custom'
    idempotencyKey: string
    customAmount?: number
    currency?: string
  }): Promise<ShadowRechargeIntent> {
    return this.request('/api/v1/recharge/create-intent', {
      method: 'POST',
      body: JSON.stringify(params),
    })
  }

  async getRechargeHistory(params?: {
    limit?: number
    offset?: number
  }): Promise<ShadowRechargeHistory> {
    const qs = new URLSearchParams()
    if (params?.limit) qs.set('limit', String(params.limit))
    if (params?.offset) qs.set('offset', String(params.offset))
    const query = qs.toString()
    return this.request(`/api/v1/recharge/history${query ? `?${query}` : ''}`)
  }

  async getRechargeDetail(orderId: string): Promise<BusinessPaymentDetail> {
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(orderId))
      throw TypeError('Invalid payment order ID')
    return this.request('/api/v1/recharge/orders/' + orderId)
  }

  async confirmRechargePayment(paymentIntentId: string): Promise<ShadowPaymentOrder> {
    return this.request('/api/v1/recharge/confirm', {
      method: 'POST',
      body: JSON.stringify({ paymentIntentId }),
    })
  }

  async getEntitlements(serverId: string): Promise<ShadowEntitlement[]> {
    return this.request(`/api/servers/${serverId}/shop/entitlements`)
  }

  async getAllEntitlements(): Promise<ShadowEntitlement[]> {
    return this.request('/api/entitlements')
  }

  async getEntitlement(entitlementId: string): Promise<ShadowEntitlement> {
    return this.request(`/api/entitlements/${entitlementId}`)
  }

  async getOAuthCommerceEntitlementAccess(params?: {
    resourceType?: string
    resourceId?: string
    capability?: string
  }): Promise<ShadowOAuthCommerceEntitlementAccess> {
    const qs = new URLSearchParams()
    if (params?.resourceType) qs.set('resourceType', params.resourceType)
    if (params?.resourceId) qs.set('resourceId', params.resourceId)
    if (params?.capability) qs.set('capability', params.capability)
    const query = qs.toString()
    return this.request(`/api/oauth/commerce/entitlements${query ? `?${query}` : ''}`)
  }

  async redeemOAuthCommerceEntitlement(
    data: ShadowOAuthCommerceEntitlementRedeemInput,
  ): Promise<ShadowOAuthCommerceEntitlementRedeemResult> {
    return this.request('/api/oauth/commerce/entitlements/redeem', {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async verifyEntitlement(entitlementId: string): Promise<{
    active: boolean
    entitlement: Record<string, unknown>
    provisioning: ShadowEntitlementProvisioning
  }> {
    return this.request(`/api/entitlements/${entitlementId}/verify`)
  }

  async cancelEntitlement(
    entitlementId: string,
    reason?: string,
  ): Promise<Record<string, unknown>> {
    return this.request(`/api/entitlements/${entitlementId}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    })
  }

  async cancelEntitlementRenewal(
    entitlementId: string,
    reason?: string,
  ): Promise<Record<string, unknown>> {
    return this.request(`/api/entitlements/${entitlementId}/cancel-renewal`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    })
  }
}
