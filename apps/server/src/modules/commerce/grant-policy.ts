import { and, asc, eq, inArray, isNull, type SQLWrapper, sql } from 'drizzle-orm'
import type { Database } from '../../db'
import {
  entitlementPeriods,
  entitlements,
  oauthApps,
  orderItems,
  orders,
  servers,
  shopFiles,
  shops,
  workspaceNodes,
  workspaces,
} from '../../db/schema'
import { apiError } from '../../lib/api-error'

type State = Pick<
  typeof entitlements.$inferSelect,
  'status' | 'isActive' | 'startsAt' | 'expiresAt' | 'cancelledAt' | 'revokedAt'
>
type Tx = Parameters<Parameters<Database['transaction']>[0]>[0]

// The lower bound is inclusive. At the exact expiry instant the grant is unavailable.
export function grantStatus(grant: State | null, now = new Date()) {
  if (!grant) return 'not_found' as const
  if (grant.revokedAt) return 'revoked' as const
  if (grant.cancelledAt) return 'cancelled' as const
  if (grant.status !== 'active') return grant.status
  if (!grant.isActive || grant.startsAt > now) return 'inactive' as const
  if (grant.expiresAt && grant.expiresAt <= now) return 'expired' as const
  return 'active' as const
}

type Value = SQLWrapper | string

// Shop-specific resource identifiers have meaning only within their own catalog.
// A file or OAuth app also has an independent owner. Recheck that association at
// read time to cover old sales and transfers between creators.
function issuerOwnsResource(shop: Value, kind: Value, resource: Value) {
  return sql<boolean>`case ${kind}::text
  when 'shop_file' then exists (
    select 1 from ${shopFiles} delivery where delivery.shop_id=${shop} and delivery.purpose='delivery'
      and delivery.id::text=${resource}::text)
  when 'workspace_file' then exists (
    select 1 from ${shops} issuer
    join ${workspaceNodes} node on node.id::text = ${resource}::text and node.kind = 'file' and node.content_ref like '/%/%'
    join ${workspaces} space on space.id = node.workspace_id
    join ${servers} team on team.id = space.server_id
    where issuer.id = ${shop}
    and coalesce(node.flags->>'source','') <> 'channel_message_attachment'
    and node.flags->>'channelId' is null
    and coalesce(node.flags#>>'{access,scope}','server')='server'
    and coalesce(node.flags#>>'{access,serverId}',team.id::text)=team.id::text and
      ((issuer.scope_kind='server' and issuer.server_id=team.id) or
       (issuer.scope_kind='user' and issuer.owner_user_id=team.owner_id)))
  when 'external_app' then exists (
    select 1 from ${shops} issuer
    left join ${servers} team on team.id = issuer.server_id
    join ${oauthApps} app on app.user_id = case when issuer.scope_kind='user' then issuer.owner_user_id else team.owner_id end
    where issuer.id=${shop} and app.is_active and
      split_part(${resource}::text, ':', 1) in (app.client_id, app.id::text))
  else true end`
}

export async function requireShopFiles(tx: Tx, shopId: string, ids: string[]) {
  const files = [...new Set(ids)]
  const locked = await tx
    .select({ id: shopFiles.id })
    .from(shopFiles)
    .where(
      and(
        eq(shopFiles.shopId, shopId),
        eq(shopFiles.purpose, 'delivery'),
        inArray(sql<string>`${shopFiles.id}::text`, files),
      ),
    )
    .orderBy(shopFiles.id)
    .for('share')
  if (locked.length !== files.length) throw apiError('ENTITLEMENT_ISSUER_FORBIDDEN', 403)
}

export async function requireGrantIssuer(
  tx: Tx,
  shopId: string,
  resource: { resourceId: string; resourceType: string },
) {
  if (resource.resourceType === 'shop_file') {
    return requireShopFiles(tx, shopId, [resource.resourceId])
  }
  if (!['workspace_file', 'external_app'].includes(resource.resourceType)) return
  if (resource.resourceType === 'workspace_file') {
    // A new sale and an edit must agree on one version, even across replicas.
    const [row] = await tx
      .select({ id: workspaceNodes.id })
      .from(workspaceNodes)
      .where(sql`${workspaceNodes.id}::text=${resource.resourceId}`)
      .for('share')
    if (!row) throw apiError('ENTITLEMENT_ISSUER_FORBIDDEN', 403)
  }
  const allowed = await tx.execute(
    sql`select 1 where ${issuerOwnsResource(shopId, resource.resourceType, resource.resourceId)}`,
  )
  if (!allowed.length) throw apiError('ENTITLEMENT_ISSUER_FORBIDDEN', 403)
}

export function authorizedGrant() {
  return issuerOwnsResource(entitlements.shopId, entitlements.resourceType, entitlements.resourceId)
}

export function activeGrant() {
  return and(
    eq(entitlements.isActive, true),
    eq(entitlements.status, 'active'),
    isNull(entitlements.cancelledAt),
    isNull(entitlements.revokedAt),
    sql`${entitlements.startsAt}<=now()`,
    sql`(${entitlements.expiresAt} is null or ${entitlements.expiresAt}>now())`,
  )!
}

// A pending charge or refund decision can still extend this right. Let
// the buyer stop renewal before manually repurchasing an expired period.
export function preventsRepurchase() {
  return sql`${entitlements.isActive} AND (
       ${entitlements.status}='pending_force_majeure_review' OR
       (${entitlements.status}='active' AND ${entitlements.cancelledAt} IS NULL AND ${entitlements.revokedAt} IS NULL
         AND (${entitlements.expiresAt} IS NULL OR ${entitlements.expiresAt}>now() OR ${entitlements.nextRenewalAt} IS NOT NULL))
    )`
}

export function belongsToOrder(orderId: string) {
  return sql`(${entitlements.orderId}=${orderId} OR ${entitlements.renewalOrderId}=${orderId}
   OR EXISTS(SELECT 1 FROM ${entitlementPeriods} ep WHERE ep.order_id=${orderId} AND ep.entitlement_id=${entitlements.id}))`
}

// The cart stores one grant per item and configuration. Count a multi-unit
// purchase only when the original paid order line backs the recorded quantity.
// Filter before LIMIT so used recent purchases cannot hide an older one.
export function availableForRedemption(appId: string) {
  const data = entitlements.metadata
  return sql`(
    select count(*) from jsonb_array_elements(
      case when jsonb_typeof(${data}->'externalRedemptions')='array'
        then ${data}->'externalRedemptions' else '[]'::jsonb end
    ) entry
    where entry->>'appId'=${appId}
      and entry->>'resourceType'=${entitlements.resourceType}
      and entry->>'resourceId'=${entitlements.resourceId}
      and entry->>'capability'=${entitlements.capability}
  ) < coalesce((
    select line.quantity
      from ${orderItems} line join ${orders} receipt on receipt.id=line.order_id
      where receipt.id=${entitlements.orderId}
        and receipt.shop_id=${entitlements.shopId}
        and receipt.buyer_id=${entitlements.userId}
        and receipt.paid_at is not null and receipt.status not in ('refunded','cancelled')
        and line.product_id=${entitlements.productId}
        and line.quantity between 2 and 99
        and line.quantity::text=${data}->>'quantity'
      limit 1
  ),1)`
}

// The application already consumed something we cannot roll back locally.
// Require a merchant or an operator to reconcile that delivery before refund.
export function needsExternalReview(
  right: Pick<typeof entitlements.$inferSelect, 'metadata' | 'resourceType'>,
) {
  const used = right.metadata?.externalRedemptions
  return right.resourceType === 'external_app' && Array.isArray(used) && used.length > 0
}

// File grants name live nodes. A destructive change must not silently replace
// the bytes or strand a buyer, including while a renewal or refund is pending.
export async function requireUnencumberedFiles(tx: Tx, ids: string[]) {
  const sorted = [...new Set(ids)].sort()
  for (let i = 0; i < sorted.length; i += 500) {
    const batch = sorted.slice(i, i + 500)
    await tx
      .select({ id: workspaceNodes.id })
      .from(workspaceNodes)
      .where(inArray(workspaceNodes.id, batch))
      .orderBy(asc(workspaceNodes.id))
      .for('update')
    const [grant] = await tx
      .select({ id: entitlements.id })
      .from(entitlements)
      .where(
        and(
          eq(entitlements.resourceType, 'workspace_file'),
          inArray(entitlements.resourceId, batch),
          preventsRepurchase(),
        ),
      )
      .limit(1)
    if (grant) throw apiError('WORKSPACE_FILE_IN_USE', 409)
  }
}
