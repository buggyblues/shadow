import { and, desc, eq } from 'drizzle-orm'
import type { Database, DatabaseTransaction } from '../../../db'
import { communityAssetDefinitions as definitions, communityAssetGrants } from '../../../db/schema'
import { apiError } from '../../../lib/api-error'
import { type Actor, actorUserId } from '../../../security/actor'
import type { EconomyAuditService } from '../../billing/services/economy-audit.service'
import type { EconomyPolicyService } from '../../billing/services/economy-policy.service'
import type { EconomyIdempotencyService } from '../../billing/services/economy-idempotency.service'

type Definition = typeof definitions.$inferSelect
type Terms = Pick<
  typeof definitions.$inferInsert,
  | 'name'
  | 'assetType'
  | 'description'
  | 'imageUrl'
  | 'giftable'
  | 'transferable'
  | 'consumable'
  | 'revocable'
  | 'expiresAfterDays'
  | 'metadata'
  | 'status'
>
type Edit =
  | { id: string; changes: Partial<Omit<Terms, 'assetType'>> }
  | { id?: undefined; changes: Terms }
const terms = ['giftable', 'transferable', 'consumable', 'revocable', 'expiresAfterDays'] as const

export class AssetCatalogService {
  constructor(
    private deps: {
      db: Database
      economyAuditService: EconomyAuditService
      economyPolicyService: EconomyPolicyService
      economyIdempotencyService: EconomyIdempotencyService
    },
  ) {}

  async list(shopId: string, { limit, offset }: { limit: number; offset: number }) {
    const rows = await this.deps.db
      .select()
      .from(definitions)
      .where(eq(definitions.shopId, shopId))
      .orderBy(desc(definitions.createdAt), desc(definitions.id))
      .offset(offset)
      .limit(limit + 1)
    return { assets: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null }
  }

  // The caller holds the shop management permission for this transaction.
  // The issuer and published asset type never come from editable metadata.
  async save(tx: DatabaseTransaction, actor: Actor, shopId: string, edit: Edit, key?: string) {
    const userId = actorUserId(actor)
    const scope = { kind: 'shop', id: shopId }
    const action = edit.id ? 'asset.definition.update' : 'asset.definition.create'
    const request = { shopId, definitionId: edit.id, ...edit.changes }
    const guard = and(
      eq(definitions.shopId, shopId),
      eq(definitions.issuerKind, 'shop'),
      eq(definitions.issuerId, shopId),
    )
    await this.deps.economyPolicyService.authorize(
      {
        actor,
        action,
        scope,
        targetUserId: userId,
        resource: { kind: 'community_asset_definition', id: edit.id },
        dataClass: 'commercial',
      },
      tx,
    )
    const write = async () => {
      let result: Definition | undefined
      if (edit.id !== undefined) {
        const [current] = await tx
          .select()
          .from(definitions)
          .where(and(guard, eq(definitions.id, edit.id)))
          .for('update')
        if (!current) throw apiError('COMMUNITY_ASSET_DEFINITION_NOT_FOUND', 404)
        if (terms.some((k) => edit.changes[k] !== undefined && edit.changes[k] !== current[k])) {
          const [issued] = await tx
            .select({ id: communityAssetGrants.id })
            .from(communityAssetGrants)
            .where(eq(communityAssetGrants.definitionId, current.id))
            .limit(1)
          if (issued) throw apiError('ISSUED_ASSET_TERMS_IMMUTABLE', 409)
        }
        ;[result] = await tx
          .update(definitions)
          .set({ ...edit.changes, updatedAt: new Date() })
          .where(eq(definitions.id, current.id))
          .returning()
      } else {
        ;[result] = await tx
          .insert(definitions)
          .values({
            ...edit.changes,
            issuerId: shopId,
            issuerKind: 'shop',
            shopId,
            createdBy: userId,
          })
          .returning()
      }
      if (!result) throw apiError('COMMUNITY_ASSET_DEFINITION_SAVE_FAILED', 409)
      await this.deps.economyAuditService.record(
        {
          actor,
          action,
          scope,
          resource: { kind: 'community_asset_definition', id: result.id },
          idempotencyKey: key,
          result: 'succeeded',
          request,
          metadata: { assetType: result.assetType, status: result.status },
        },
        tx,
      )
      return result.id
    }
    const id = key
      ? await this.deps.economyIdempotencyService.once(
          tx,
          { actorUserId: userId, key, action, request },
          write,
        )
      : await write()
    const [saved] = await tx
      .select()
      .from(definitions)
      .where(and(guard, eq(definitions.id, id)))
    if (!saved) throw apiError('COMMUNITY_ASSET_DEFINITION_NOT_FOUND', 404)
    return saved
  }
}
