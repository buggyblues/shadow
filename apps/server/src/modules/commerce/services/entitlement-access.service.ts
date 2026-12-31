import { isDeepStrictEqual } from 'node:util'
import { requireEconomyActivity } from '../../../security/economy-account'
import { grantStatus as accessStatus } from '../grant-policy'
import type { EntitlementDao } from '../data/entitlement.dao'
import type { Database } from '../../../db'
import { apiError } from '../../../lib/api-error'
import type { OAuthActor } from '../../../security/actor'
import type { EconomyIdempotencyService } from '../../billing/services/economy-idempotency.service'

type EntitlementAccessStatus = ReturnType<typeof accessStatus>
type EntitlementAccessRecord = NonNullable<Awaited<ReturnType<EntitlementDao['findById']>>>

function summarize(entitlement: EntitlementAccessRecord | null) {
  if (!entitlement) return null
  return {
    id: entitlement.id,
    status: entitlement.status,
    capability: entitlement.capability,
    resourceType: entitlement.resourceType,
    resourceId: entitlement.resourceId,
    productId: entitlement.productId ?? null,
    shopId: entitlement.shopId ?? null,
    orderId: entitlement.orderId ?? null,
    offerId: entitlement.offerId ?? null,
    expiresAt: entitlement.expiresAt,
  }
}

type ExternalRedemptionRecord = {
  appId: string
  resourceType: string
  resourceId: string
  capability: string
  idempotencyKey: string
  redeemedAt: string
  metadata?: Record<string, unknown>
}

type ExternalCommerceAccessResult = {
  allowed: boolean
  status: EntitlementAccessStatus
  reasonCode: string | null
  resourceType: string
  resourceId: string
  capability: string
  app: { id: string }
  entitlement: ReturnType<typeof summarize>
}

type ExternalCommerceRedeemResult = {
  redeemed: true
  resourceType: string
  resourceId: string
  capability: string
  app: { id: string }
  entitlement: NonNullable<ReturnType<typeof summarize>>
  redemption: ExternalRedemptionRecord
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function getExternalRedemptions(
  metadata: Record<string, unknown> | null | undefined,
): ExternalRedemptionRecord[] {
  if (!metadata) return []
  const value = metadata.externalRedemptions
  if (!Array.isArray(value)) return []
  return value.filter((item): item is ExternalRedemptionRecord => {
    return (
      isRecord(item) &&
      typeof item.appId === 'string' &&
      typeof item.resourceType === 'string' &&
      typeof item.resourceId === 'string' &&
      typeof item.capability === 'string' &&
      typeof item.idempotencyKey === 'string' &&
      typeof item.redeemedAt === 'string'
    )
  })
}

export class EntitlementAccessService {
  constructor(
    private deps: {
      db: Database
      entitlementDao: EntitlementDao
      economyIdempotencyService: EconomyIdempotencyService
    },
  ) {}

  async checkResourceAccess(input: {
    userId: string
    resourceType: string
    resourceId: string
    capability?: string
    capabilities?: string[]
    serverId?: string | null
    shopId?: string
    entitlementId?: string
  }) {
    if (!input.shopId && !['workspace_file', 'external_app'].includes(input.resourceType))
      throw apiError('ENTITLEMENT_SHOP_REQUIRED', 400)
    const capabilities = input.capabilities?.length
      ? input.capabilities
      : [input.capability ?? 'use']
    const entitlements = await this.deps.entitlementDao.findResourceEntitlements({
      userId: input.userId,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      capabilities,
      serverId: input.serverId,
      shopId: input.shopId,
      entitlementId: input.entitlementId,
      limit: 10,
    })
    const active =
      entitlements.find((entitlement) => accessStatus(entitlement) === 'active') ?? null
    const fallback = active ?? entitlements[0] ?? null
    const status = accessStatus(fallback)

    return {
      allowed: status === 'active',
      status,
      reasonCode: status === 'active' ? null : `ENTITLEMENT_${status.toUpperCase()}`,
      entitlement: summarize(fallback),
    }
  }

  async checkOAuthExternalAppAccess(input: {
    actor: OAuthActor
    resourceType?: string
    resourceId?: string
    capability?: string
  }): Promise<ExternalCommerceAccessResult> {
    const resource = this.normalizeOAuthExternalResource(input)
    const access = await this.checkResourceAccess({
      userId: input.actor.userId,
      resourceType: resource.resourceType,
      resourceId: resource.resourceId,
      capability: resource.capability,
    })

    return {
      ...access,
      resourceType: resource.resourceType,
      resourceId: resource.resourceId,
      capability: resource.capability,
      app: { id: input.actor.appId },
    }
  }

  async redeemOAuthExternalAppEntitlement(input: {
    actor: OAuthActor
    idempotencyKey: string
    resourceType?: string
    resourceId?: string
    capability?: string
    metadata?: Record<string, unknown>
  }): Promise<ExternalCommerceRedeemResult> {
    const resource = this.normalizeOAuthExternalResource(input)
    const action = `oauth-commerce-redeem:${input.actor.appId}`
    const key = { actorUserId: input.actor.userId, key: input.idempotencyKey, action }
    const commands = this.deps.economyIdempotencyService
    const replay = async () => {
      const saved = await commands.getCompleted<ExternalCommerceRedeemResult>(key)
      if (
        saved &&
        (saved.resourceId !== resource.resourceId ||
          saved.resourceType !== resource.resourceType ||
          saved.capability !== resource.capability ||
          !isDeepStrictEqual(saved.redemption.metadata, input.metadata))
      )
        throw apiError('IDEMPOTENCY_KEY_CONFLICT', 409)
      return saved
    }
    const cached = await replay()
    if (cached) return cached
    try {
      return await this.deps.db.transaction(async (tx) => {
        await requireEconomyActivity(tx, input.actor.userId)
        await commands.begin(key, tx)
        const lookup = {
          userId: input.actor.userId,
          resourceType: resource.resourceType,
          resourceId: resource.resourceId,
          capabilities: [resource.capability],
          limit: 1,
        }
        const [redeemable] = await this.deps.entitlementDao.findResourceEntitlements(
          { ...lookup, lock: true, redeemableBy: input.actor.appId },
          tx,
        )
        if (!redeemable || accessStatus(redeemable) !== 'active') {
          const [existing] = await this.deps.entitlementDao.findResourceEntitlements(lookup, tx)
          if (existing && accessStatus(existing) === 'active')
            throw apiError('EXTERNAL_ENTITLEMENT_ALREADY_REDEEMED', 409, resource)
          throw apiError('EXTERNAL_ENTITLEMENT_NOT_ACTIVE', 404, resource)
        }

        const redemption: ExternalRedemptionRecord = {
          appId: input.actor.appId,
          resourceType: resource.resourceType,
          resourceId: resource.resourceId,
          capability: resource.capability,
          idempotencyKey: input.idempotencyKey,
          redeemedAt: new Date().toISOString(),
          ...(input.metadata ? { metadata: input.metadata } : {}),
        }
        const metadata = {
          ...(redeemable.metadata ?? {}),
          externalRedemptions: [...getExternalRedemptions(redeemable.metadata), redemption],
        }
        const updated = await this.deps.entitlementDao.update(redeemable.id, { metadata }, tx)
        if (!updated) throw apiError('ENTITLEMENT_REDEEM_UPDATE_FAILED', 500)

        const response: ExternalCommerceRedeemResult = {
          redeemed: true,
          resourceType: resource.resourceType,
          resourceId: resource.resourceId,
          capability: resource.capability,
          app: { id: input.actor.appId },
          entitlement: summarize(updated)!,
          redemption,
        }

        await commands.complete({ ...key, referenceId: updated.id, response }, tx)
        return response
      })
    } catch (error) {
      // A competing transaction may have committed between the read and
      // insertion. Reuse its receipt only for the exact same operation.
      if ((error as { code?: string }).code === 'ECONOMY_OPERATION_COMPLETED') {
        const completed = await replay()
        if (completed) return completed
      }
      throw error
    }
  }

  private normalizeOAuthExternalResource(input: {
    actor: OAuthActor
    resourceType?: string
    resourceId?: string
    capability?: string
  }) {
    const resourceType = input.resourceType ?? 'external_app'
    const resourceOwnerIds = [input.actor.appId, input.actor.appClientId].filter(
      (value): value is string => Boolean(value),
    )
    const resourceId = input.resourceId ?? input.actor.appClientId ?? input.actor.appId
    const capability = input.capability ?? 'use'

    if (resourceType !== 'external_app') {
      throw apiError('OAUTH_COMMERCE_RESOURCE_TYPE_FORBIDDEN', 403, {
        resourceType,
      })
    }
    const ownsResource = resourceOwnerIds.some(
      (ownerId) => resourceId === ownerId || resourceId.startsWith(`${ownerId}:`),
    )
    if (!ownsResource) {
      throw apiError('OAUTH_COMMERCE_RESOURCE_FORBIDDEN', 403, {
        resourceType,
        resourceId,
      })
    }

    return { resourceType, resourceId, capability }
  }
}
