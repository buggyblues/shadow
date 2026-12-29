import { createHash } from 'node:crypto'
import { and, desc, eq, inArray, lte, sql } from 'drizzle-orm'
import type { Database, DatabaseTransaction } from '../../../db'
import {
  communityAssetDefinitions,
  communityAssetGrants,
  communityAssetTransferLogs,
} from '../../../db/schema'
import { apiError } from '../../../lib/api-error'
import { type Actor, actorFromUserId, actorUserId } from '../../../security/actor'
import type { EconomyAuditService } from '../../billing/services/economy-audit.service'
import type { EconomyPolicyService } from '../../billing/services/economy-policy.service'

type AssetGrant = typeof communityAssetGrants.$inferSelect
type Transfer = typeof communityAssetTransferLogs.$inferSelect
type DbLike = Database | Parameters<Parameters<Database['transaction']>[0]>[0]
function effectiveGrant(grant: AssetGrant): AssetGrant {
  if (
    (grant.status === 'active' || grant.status === 'locked') &&
    grant.expiresAt &&
    grant.expiresAt.getTime() <= Date.now()
  )
    return { ...grant, status: 'expired', remainingQuantity: 0 }
  return grant
}

function addDays(days?: number | null) {
  return days && days > 0 ? new Date(Date.now() + days * 86_400_000) : null
}

export class CommunityAssetService {
  constructor(
    private deps: {
      db: Database
      economyPolicyService: EconomyPolicyService
      economyAuditService: EconomyAuditService
    },
  ) {}

  async listUserAssets(userId: string, { limit, offset }: { limit: number; offset: number }) {
    const rows = await this.deps.db
      .select({ grant: communityAssetGrants, definition: communityAssetDefinitions })
      .from(communityAssetGrants)
      .innerJoin(
        communityAssetDefinitions,
        eq(communityAssetDefinitions.id, communityAssetGrants.definitionId),
      )
      .where(eq(communityAssetGrants.ownerUserId, userId))
      .orderBy(desc(communityAssetGrants.createdAt), desc(communityAssetGrants.id))
      .limit(limit + 1)
      .offset(offset)
    return {
      assets: rows.slice(0, limit).map((row) => ({ ...row, grant: effectiveGrant(row.grant) })),
      nextOffset: rows.length > limit ? offset + limit : null,
    }
  }

  async getGrant(grantId: string, db: DbLike = this.deps.db, lock = false) {
    const query = db
      .select({ grant: communityAssetGrants, definition: communityAssetDefinitions })
      .from(communityAssetGrants)
      .innerJoin(
        communityAssetDefinitions,
        eq(communityAssetDefinitions.id, communityAssetGrants.definitionId),
      )
      .where(eq(communityAssetGrants.id, grantId))
      .limit(1)
    const [row] = await (lock ? query.for('update', { of: communityAssetGrants }) : query)
    return row && !lock ? { ...row, grant: effectiveGrant(row.grant) } : (row ?? null)
  }

  private async getGrantByTransferLog(
    idempotencyKey: string,
    db: DbLike,
    expected: Partial<Transfer>,
  ) {
    const [existingLog] = await db
      .select()
      .from(communityAssetTransferLogs)
      .where(eq(communityAssetTransferLogs.idempotencyKey, idempotencyKey))
      .limit(1)
    if (!existingLog) return null
    if (
      !existingLog.grantId ||
      Object.entries(expected).some(([key, value]) => existingLog[key as keyof Transfer] !== value)
    )
      throw apiError('IDEMPOTENCY_KEY_CONFLICT', 409)

    const [grant] = await db
      .select()
      .from(communityAssetGrants)
      .where(eq(communityAssetGrants.id, existingLog.grantId))
      .limit(1)
    if (!grant || grant.ownerUserId !== (existingLog.toUserId ?? existingLog.fromUserId))
      throw apiError('IDEMPOTENCY_KEY_CONFLICT', 409)
    return grant
  }

  async grantToUser(
    input: {
      actor: Actor
      ownerUserId: string
      definitionId: string
      sourceKind: string
      sourceId?: string | null
      quantity?: number
      idempotencyKey: string
      metadata?: Record<string, unknown>
    },
    db: DbLike = this.deps.db,
  ): Promise<AssetGrant> {
    if (db === this.deps.db) return this.deps.db.transaction((tx) => this.grantToUser(input, tx))
    const quantity = input.quantity ?? 1
    if (!Number.isSafeInteger(quantity) || quantity < 1)
      throw apiError('COMMUNITY_ASSET_QUANTITY_INVALID', 400)
    const existingGrant = await this.getGrantByTransferLog(input.idempotencyKey, db, {
      action: 'grant',
      toUserId: input.ownerUserId,
      quantity,
      definitionId: input.definitionId,
      referenceType: input.sourceKind,
      referenceId: input.sourceId ?? null,
    })
    if (existingGrant) return existingGrant

    const [definition] = await db
      .select()
      .from(communityAssetDefinitions)
      .where(eq(communityAssetDefinitions.id, input.definitionId))
      .limit(1)
      .for('share')
    if (!definition || definition.status !== 'active') {
      throw apiError('COMMUNITY_ASSET_DEFINITION_NOT_ACTIVE', 400)
    }

    await this.deps.economyPolicyService.authorize(
      {
        actor: input.actor,
        action: 'asset.grant',
        resource: { kind: 'community_asset_definition', id: input.definitionId },
        scope: { kind: 'community_asset', id: input.definitionId },
        dataClass: 'commercial',
        requiredScope: 'economy:assets:write',
        targetUserId: input.ownerUserId,
      },
      db,
    )

    const [grant] = await db
      .insert(communityAssetGrants)
      .values({
        definitionId: input.definitionId,
        ownerUserId: input.ownerUserId,
        sourceKind: input.sourceKind,
        sourceId: input.sourceId ?? null,
        quantity,
        remainingQuantity: quantity,
        expiresAt: addDays(definition.expiresAfterDays),
        metadata: input.metadata ?? {},
      })
      .returning()
    if (!grant) throw apiError('COMMUNITY_ASSET_GRANT_FAILED', 500)

    await db.insert(communityAssetTransferLogs).values({
      definitionId: input.definitionId,
      grantId: grant.id,
      toUserId: input.ownerUserId,
      quantity,
      action: 'grant',
      referenceType: input.sourceKind,
      referenceId: input.sourceId ?? null,
      idempotencyKey: input.idempotencyKey,
    })

    await this.deps.economyAuditService.record(
      {
        actor: input.actor,
        action: 'asset.grant',
        resource: { kind: 'community_asset_grant', id: grant.id },
        scope: { kind: 'community_asset_definition', id: input.definitionId },
        idempotencyKey: input.idempotencyKey,
        result: 'succeeded',
        metadata: { ownerUserId: input.ownerUserId, quantity },
      },
      db,
    )

    return grant
  }

  async transferGrant(
    input: {
      actorUserId: string
      recipientUserId: string
      grantId: string
      quantity?: number
      referenceType: string
      referenceId: string
      idempotencyKey: string
      actor?: Actor
    },
    db: DbLike = this.deps.db,
  ): Promise<AssetGrant> {
    if (db === this.deps.db) return this.deps.db.transaction((tx) => this.transferGrant(input, tx))
    if (
      input.actor &&
      input.actor.kind !== 'system' &&
      actorUserId(input.actor) !== input.actorUserId
    )
      throw apiError('TRANSFER_ACTOR_MISMATCH', 403)
    if (input.actorUserId === input.recipientUserId) throw apiError('GIFT_SELF_NOT_ALLOWED', 400)
    const quantity = input.quantity ?? 1
    if (!Number.isSafeInteger(quantity) || quantity < 1)
      throw apiError('COMMUNITY_ASSET_QUANTITY_INVALID', 400)
    const existingGrant = await this.getGrantByTransferLog(input.idempotencyKey, db, {
      action: 'gift',
      fromUserId: input.actorUserId,
      toUserId: input.recipientUserId,
      quantity,
      referenceType: input.referenceType,
      referenceId: input.referenceId,
    })
    if (existingGrant) return existingGrant

    const row = await this.getGrant(input.grantId, db, true)
    if (!row) throw apiError('COMMUNITY_ASSET_GRANT_NOT_FOUND', 404)
    if (row.grant.ownerUserId !== input.actorUserId) {
      throw apiError('COMMUNITY_ASSET_OWNER_MISMATCH', 403)
    }
    if (row.grant.expiresAt && row.grant.expiresAt.getTime() <= Date.now())
      throw apiError('COMMUNITY_ASSET_EXPIRED', 409)
    if (!row.definition.giftable) throw apiError('COMMUNITY_ASSET_NOT_GIFTABLE', 400)
    if (row.grant.status !== 'active' || row.grant.remainingQuantity < quantity) {
      throw apiError('COMMUNITY_ASSET_GRANT_UNAVAILABLE', 400)
    }
    const actor = input.actor ?? actorFromUserId(input.actorUserId)
    await this.deps.economyPolicyService.authorize(
      {
        actor,
        action: 'asset.transfer',
        resource: { kind: 'community_asset_grant', id: input.grantId },
        scope: { kind: 'community_asset_definition', id: row.definition.id },
        dataClass: 'commercial',
        requiredScope: 'economy:assets:write',
        targetUserId: input.actorUserId,
      },
      db,
    )

    const updated = await db
      .update(communityAssetGrants)
      .set({
        remainingQuantity: sql`${communityAssetGrants.remainingQuantity} - ${quantity}`,
        status: row.grant.remainingQuantity === quantity ? 'consumed' : 'active',
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(communityAssetGrants.id, input.grantId),
          eq(communityAssetGrants.ownerUserId, input.actorUserId),
          eq(communityAssetGrants.status, 'active'),
          sql`${communityAssetGrants.remainingQuantity} >= ${quantity}`,
        ),
      )
      .returning({ id: communityAssetGrants.id })
    if (updated.length === 0) throw apiError('COMMUNITY_ASSET_GRANT_CONFLICT', 409)

    const [newGrant] = await db
      .insert(communityAssetGrants)
      .values({
        definitionId: row.definition.id,
        ownerUserId: input.recipientUserId,
        sourceKind: 'gift',
        sourceId: input.referenceId,
        quantity,
        remainingQuantity: quantity,
        expiresAt: row.grant.expiresAt,
        metadata: {},
      })
      .returning()
    if (!newGrant) throw apiError('COMMUNITY_ASSET_GIFT_GRANT_FAILED', 500)

    await db.insert(communityAssetTransferLogs).values({
      definitionId: row.definition.id,
      grantId: newGrant.id,
      fromUserId: input.actorUserId,
      toUserId: input.recipientUserId,
      quantity,
      action: 'gift',
      referenceType: input.referenceType,
      referenceId: input.referenceId,
      idempotencyKey: input.idempotencyKey,
    })
    await this.deps.economyAuditService.record(
      {
        actor,
        action: 'asset.transfer',
        resource: { kind: 'community_asset_grant', id: newGrant.id },
        scope: { kind: 'community_asset_definition', id: row.definition.id },
        idempotencyKey: input.idempotencyKey,
        result: 'succeeded',
        metadata: {
          fromGrantId: input.grantId,
          fromUserId: input.actorUserId,
          toUserId: input.recipientUserId,
          quantity,
        },
      },
      db,
    )

    return newGrant
  }

  private async mutateGrantStatus(input: {
    actor: Actor
    actorUserId: string
    grantId: string
    fromStatuses: Array<'active' | 'locked'>
    toStatus: 'active' | 'locked' | 'revoked' | 'expired' | 'consumed'
    action: 'asset.lock' | 'asset.unlock' | 'asset.revoke' | 'asset.expire' | 'asset.consume'
    transferAction: 'lock' | 'unlock' | 'revoke' | 'expire' | 'consume'
    idempotencyKey: string
    referenceType: string
    referenceId: string
    zeroRemaining?: boolean
    db?: DatabaseTransaction
  }): Promise<AssetGrant> {
    if (!input.db) {
      if (input.actor.kind === 'system' || actorUserId(input.actor) !== input.actorUserId)
        throw apiError('COMMUNITY_ASSET_OWNER_MISMATCH', 403)
      const key =
        'asset:' +
        createHash('sha256')
          .update(JSON.stringify([input.actorUserId, input.idempotencyKey]))
          .digest('hex')
      return this.deps.db.transaction((tx) =>
        this.mutateGrantStatus({ ...input, db: tx, idempotencyKey: key }),
      )
    }
    const db = input.db
    if (input.actor.kind !== 'system')
      await db.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${input.idempotencyKey},0))`,
      )
    const row = await this.getGrant(input.grantId, db, true)
    if (!row) throw apiError('COMMUNITY_ASSET_GRANT_NOT_FOUND', 404)
    if (row.grant.ownerUserId !== input.actorUserId)
      throw apiError('COMMUNITY_ASSET_OWNER_MISMATCH', 403)
    await this.deps.economyPolicyService.authorize(
      {
        actor: input.actor,
        action: input.action,
        resource: { kind: 'community_asset_grant', id: input.grantId },
        scope: { kind: 'community_asset_definition', id: row.definition.id },
        dataClass: 'commercial',
        requiredScope: 'economy:assets:write',
        targetUserId: input.actorUserId,
      },
      db,
    )

    const existingGrant = await this.getGrantByTransferLog(input.idempotencyKey, db, {
      fromUserId: input.actorUserId,
      action: input.transferAction,
      grantId: input.grantId,
      referenceType: input.referenceType,
      referenceId: input.referenceId,
    })
    if (existingGrant) return effectiveGrant(existingGrant)
    if (input.transferAction === 'consume' && !row.definition.consumable)
      throw apiError('COMMUNITY_ASSET_NOT_CONSUMABLE', 400)
    if (input.transferAction === 'revoke' && !row.definition.revocable)
      throw apiError('COMMUNITY_ASSET_NOT_REVOCABLE', 409)
    if (
      input.transferAction !== 'expire' &&
      row.grant.expiresAt &&
      row.grant.expiresAt.getTime() <= Date.now()
    )
      throw apiError('COMMUNITY_ASSET_EXPIRED', 409)
    if (!input.fromStatuses.includes(row.grant.status as 'active' | 'locked')) {
      throw apiError('COMMUNITY_ASSET_GRANT_UNAVAILABLE', 400)
    }

    const [updated] = await db
      .update(communityAssetGrants)
      .set({
        status: input.toStatus,
        ...(input.zeroRemaining ? { remainingQuantity: 0 } : {}),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(communityAssetGrants.id, input.grantId),
          eq(communityAssetGrants.ownerUserId, input.actorUserId),
          inArray(communityAssetGrants.status, input.fromStatuses),
        ),
      )
      .returning()
    if (!updated) throw apiError('COMMUNITY_ASSET_GRANT_CONFLICT', 409)

    await db.insert(communityAssetTransferLogs).values({
      definitionId: row.definition.id,
      grantId: input.grantId,
      fromUserId: input.actorUserId,
      quantity: row.grant.remainingQuantity,
      action: input.transferAction,
      referenceType: input.referenceType,
      referenceId: input.referenceId,
      idempotencyKey: input.idempotencyKey,
    })
    await this.deps.economyAuditService.record(
      {
        actor: input.actor,
        action: input.action,
        resource: { kind: 'community_asset_grant', id: input.grantId },
        scope: { kind: 'community_asset_definition', id: row.definition.id },
        idempotencyKey: input.idempotencyKey,
        result: 'succeeded',
        metadata: {
          fromStatus: row.grant.status,
          toStatus: input.toStatus,
          quantity: row.grant.remainingQuantity,
        },
      },
      db,
    )
    return updated
  }

  // An order reversal may reclaim only the original unused grant. Do not
  // follow a transfer to another account or undo an independent moderation lock.
  async reverseDelivery(
    tx: DatabaseTransaction,
    input: { grantId: string; buyerId: string; jobId: string; orderId: string },
  ) {
    const [row] = await tx
      .select({ grant: communityAssetGrants, revocable: communityAssetDefinitions.revocable })
      .from(communityAssetGrants)
      .innerJoin(
        communityAssetDefinitions,
        eq(communityAssetDefinitions.id, communityAssetGrants.definitionId),
      )
      .where(eq(communityAssetGrants.id, input.grantId))
      .for('update')
    if (
      !row ||
      row.grant.ownerUserId !== input.buyerId ||
      row.grant.sourceKind !== 'commerce_fulfillment' ||
      row.grant.sourceId !== input.jobId ||
      row.grant.metadata?.orderId !== input.orderId
    )
      throw apiError('DELIVERY_ASSET_REVIEW_REQUIRED', 409)
    const { grant } = row
    if (grant.status === 'revoked' || grant.status === 'expired') return
    if (!row.revocable || grant.status !== 'active' || grant.quantity !== grant.remainingQuantity)
      throw apiError('DELIVERY_ASSET_REVIEW_REQUIRED', 409)
    const reversed = await this.mutateGrantStatus({
      actor: { kind: 'system', service: 'commerce-refund', capabilities: ['economy:assets:write'] },
      actorUserId: input.buyerId,
      grantId: input.grantId,
      fromStatuses: ['active'],
      toStatus: 'revoked',
      action: 'asset.revoke',
      transferAction: 'revoke',
      idempotencyKey: 'commerce:refund:' + input.jobId,
      referenceType: 'order_refund',
      referenceId: input.orderId,
      zeroRemaining: true,
      db: tx,
    })
    if (reversed.id !== grant.id || reversed.status !== 'revoked')
      throw apiError('DELIVERY_ASSET_REVIEW_REQUIRED', 409)
  }

  async lockGrant(input: {
    actorUserId: string
    grantId: string
    idempotencyKey: string
    referenceType?: string
    referenceId?: string
    actor?: Actor
  }) {
    return this.mutateGrantStatus({
      actor: input.actor ?? actorFromUserId(input.actorUserId),
      actorUserId: input.actorUserId,
      grantId: input.grantId,
      fromStatuses: ['active'],
      toStatus: 'locked',
      action: 'asset.lock',
      transferAction: 'lock',
      idempotencyKey: input.idempotencyKey,
      referenceType: input.referenceType ?? 'asset_grant',
      referenceId: input.referenceId ?? input.grantId,
    })
  }

  async unlockGrant(input: {
    actorUserId: string
    grantId: string
    idempotencyKey: string
    referenceType?: string
    referenceId?: string
    actor?: Actor
  }) {
    return this.mutateGrantStatus({
      actor: input.actor ?? actorFromUserId(input.actorUserId),
      actorUserId: input.actorUserId,
      grantId: input.grantId,
      fromStatuses: ['locked'],
      toStatus: 'active',
      action: 'asset.unlock',
      transferAction: 'unlock',
      idempotencyKey: input.idempotencyKey,
      referenceType: input.referenceType ?? 'asset_grant',
      referenceId: input.referenceId ?? input.grantId,
    })
  }

  async revokeGrant(input: {
    actorUserId: string
    grantId: string
    idempotencyKey: string
    reason?: string
    actor?: Actor
  }) {
    return this.mutateGrantStatus({
      actor: input.actor ?? actorFromUserId(input.actorUserId),
      actorUserId: input.actorUserId,
      grantId: input.grantId,
      fromStatuses: ['active', 'locked'],
      toStatus: 'revoked',
      action: 'asset.revoke',
      transferAction: 'revoke',
      idempotencyKey: input.idempotencyKey,
      referenceType: 'asset_revoke',
      referenceId: input.reason ?? input.grantId,
      zeroRemaining: true,
    })
  }

  async expireDueGrants(input: { actor: Actor; now?: Date; limit?: number }) {
    await this.deps.economyPolicyService.authorize({
      actor: input.actor,
      action: 'asset.expire',
      resource: { kind: 'community_asset_grant' },
      scope: { kind: 'community_asset_grant' },
      dataClass: 'commercial',
      requiredScope: 'economy:assets:write',
    })
    const now = input.now ?? new Date()
    return this.deps.db.transaction(async (tx) => {
      const due = await tx
        .select()
        .from(communityAssetGrants)
        .where(
          and(
            inArray(communityAssetGrants.status, ['active', 'locked']),
            lte(communityAssetGrants.expiresAt, now),
          ),
        )
        .orderBy(communityAssetGrants.expiresAt, communityAssetGrants.id)
        .limit(Math.min(Math.max(input.limit ?? 100, 1), 500))
        .for('update', { skipLocked: true })
      const expired = []
      for (const grant of due) {
        const result = await this.mutateGrantStatus({
          db: tx,
          actor: input.actor,
          actorUserId: grant.ownerUserId,
          grantId: grant.id,
          fromStatuses: ['active', 'locked'],
          toStatus: 'expired',
          action: 'asset.expire',
          transferAction: 'expire',
          referenceType: 'asset_expiry',
          referenceId: grant.expiresAt!.toISOString(),
          zeroRemaining: true,
          idempotencyKey: 'asset-expire:' + grant.id + ':' + grant.expiresAt!.getTime(),
        })
        expired.push(result)
      }
      return expired
    })
  }

  async consume(input: {
    actorUserId: string
    grantId: string
    idempotencyKey: string
    actor?: Actor
  }) {
    return this.mutateGrantStatus({
      actor: input.actor ?? actorFromUserId(input.actorUserId),
      actorUserId: input.actorUserId,
      grantId: input.grantId,
      fromStatuses: ['active'],
      toStatus: 'consumed',
      action: 'asset.consume',
      transferAction: 'consume',
      referenceType: 'asset_grant',
      referenceId: input.grantId,
      zeroRemaining: true,
      idempotencyKey: input.idempotencyKey,
    })
  }
}
