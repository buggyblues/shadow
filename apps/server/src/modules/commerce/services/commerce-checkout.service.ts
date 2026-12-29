import { apiError } from '../../../lib/api-error'
import type { WalletService } from '../../billing/services/wallet.service'
import type { WorkspaceNodeDao } from '../../storage/data/workspace-node.dao'
import { implicitSku } from '../sku-selection'
import type { CommerceOfferService } from './commerce-offer.service'
import { isActiveWindow } from './commerce-offer.service'
import type { DeliveryPolicyService } from './delivery-policy.service'
import type { EntitlementAccessService } from './entitlement-access.service'
import { resolveProductEntitlementResource } from './entitlement-resource'
import type { ShopScopeService } from './shop-scope.service'

const PAID_FILE_ACCESS_CAPABILITIES = ['view', 'use', 'download']

function primaryAction(input: { viewerState: string; paidFileId: string | null }) {
  if (input.viewerState === 'unavailable') return 'unavailable'
  if (input.viewerState === 'active') return input.paidFileId ? 'open_content' : 'view_detail'
  if (input.viewerState === 'expired') return 'renew'
  if (input.viewerState === 'not_purchased') return 'purchase'
  return 'view_detail'
}

export class CommerceCheckoutService {
  constructor(
    private deps: {
      deliveryPolicyService: DeliveryPolicyService
      shopScopeService: ShopScopeService
      commerceOfferService: CommerceOfferService
      entitlementAccessService: EntitlementAccessService
      workspaceNodeDao: WorkspaceNodeDao
      walletService: WalletService
    },
  ) {}

  async previewOffer(input: {
    userId: string
    actorId: string
    offerId: string
    skuId?: string
    includeWallet?: boolean
  }) {
    const { offer, product, shop, activeSeller } =
      await this.deps.commerceOfferService.getOfferBundle(input.offerId)
    const actor = input.actorId
    await this.deps.shopScopeService.requireVisibleShop(shop.id, actor)
    if (offer.visibility === 'private' || offer.status !== 'active')
      await this.deps.shopScopeService.requireShopManager(shop.id, actor)
    if (
      actor !== input.userId &&
      (!activeSeller ||
        ![offer.sellerUserId, offer.sellerBotUserId, shop.ownerUserId].includes(actor))
    )
      throw apiError('COMMERCE_VIEWER_STATE_FORBIDDEN', 403)
    const sku = input.skuId
      ? product.skus.find((item) => item.id === input.skuId)
      : implicitSku(product.skus, product.basePrice)
    if (input.skuId && (!sku || !sku.isActive)) throw apiError('SKU_NOT_AVAILABLE', 400)

    const skuRequired = Boolean(!sku && product.skus.length)
    const offerAvailable =
      activeSeller &&
      offer.status === 'active' &&
      product.status === 'active' &&
      shop.status === 'active' &&
      isActiveWindow(offer) &&
      !skuRequired &&
      (!sku || sku.stock > 0)
    const resource = resolveProductEntitlementResource(product)
    const config = Array.isArray(product.entitlementConfig)
      ? product.entitlementConfig[0]
      : product.entitlementConfig
    const deliverables = await this.deps.commerceOfferService.listDeliverablesForOffer(offer.id)
    await this.deps.deliveryPolicyService.preview(shop.id, resource, deliverables)
    const paidFileDeliverable = deliverables.find(
      (deliverable) =>
        deliverable.status === 'active' &&
        deliverable.kind === 'paid_file' &&
        deliverable.resourceType === 'workspace_file',
    )
    const paidFileId =
      paidFileDeliverable?.resourceId ??
      (resource?.resourceType === 'workspace_file' ? resource.resourceId : null)
    const paidFile = paidFileId ? await this.deps.workspaceNodeDao.findById(paidFileId) : null
    const access =
      resource?.resourceType && resource.resourceId
        ? await this.deps.entitlementAccessService.checkResourceAccess({
            userId: input.userId,
            shopId: shop.id,
            resourceType: resource.resourceType,
            resourceId: resource.resourceId,
            capabilities:
              resource.resourceType === 'workspace_file'
                ? Array.from(new Set([resource.capability, ...PAID_FILE_ACCESS_CAPABILITIES]))
                : [resource.capability],
          })
        : null
    const viewerState = !offerAvailable
      ? 'unavailable'
      : access?.allowed
        ? 'active'
        : access?.status === 'expired'
          ? 'expired'
          : access?.status === 'revoked' || access?.status === 'cancelled'
            ? access.status
            : 'not_purchased'
    const price = offer.priceOverride ?? sku?.price ?? product.basePrice
    const wallet =
      actor === input.userId && input.includeWallet
        ? await this.deps.walletService.getWallet(input.userId)
        : null
    const available = wallet ? Math.max(0, wallet.balance - (wallet.frozenAmount ?? 0)) : 0
    const action = primaryAction({
      viewerState,
      paidFileId: resource?.resourceType === 'shop_file' ? resource.resourceId : paidFileId,
    })
    const balance = wallet
      ? {
          current: available,
          afterPurchase: available - price,
          shortfall: Math.max(0, price - available),
        }
      : null
    return {
      offer: {
        id: offer.id,
        status: offer.status,
        sellerBotUserId: offer.sellerBotUserId,
        available: offerAvailable,
        skuRequired,
        allowedSurfaces: offer.allowedSurfaces,
      },
      shop: {
        id: shop.id,
        name: shop.name,
        scopeKind: shop.scopeKind,
        logoUrl: shop.logoUrl,
      },
      product: {
        id: product.id,
        name: product.name,
        summary: product.summary,
        imageUrl: sku?.imageUrl ?? product.media?.[0]?.url ?? null,
        type: product.type,
        billingMode: product.billingMode,
        price,
        currency: offer.currency ?? product.currency,
        durationSeconds: config?.durationSeconds ?? config?.renewalPeriodSeconds ?? null,
      },
      entitlement: resource
        ? {
            resourceType: resource.resourceType,
            resourceId: resource.resourceId,
            capability: resource.capability,
            access,
          }
        : null,
      paidFile:
        paidFile && paidFile.kind === 'file'
          ? {
              id: paidFile.id,
              name: paidFile.name,
              mime: paidFile.mime,
              sizeBytes: paidFile.sizeBytes,
              previewUrl: paidFile.previewUrl,
            }
          : null,
      deliverables: deliverables.map((deliverable) => ({
        id: deliverable.id,
        kind: deliverable.kind,
        resourceType: deliverable.resourceType,
        resourceId: deliverable.resourceId,
        status: deliverable.status,
      })),
      viewerState,
      primaryAction: action,
      balance,
    }
  }
}
