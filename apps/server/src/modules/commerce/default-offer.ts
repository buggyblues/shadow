import { and, eq, sql } from 'drizzle-orm'
import type { Database, DatabaseTransaction } from '../../db'
import { sellerForShop } from './merchant-policy'
import { commerceOffers, products, shops } from '../../db/schema'
import { apiError } from '../../lib/api-error'

export async function lookupDefaultOffer(db: Database | DatabaseTransaction, productId: string) {
  const [row] = await db
    .select()
    .from(commerceOffers)
    .where(
      and(
        eq(commerceOffers.productId, productId),
        sql`${commerceOffers.metadata}->'defaultOffer' = 'true'::jsonb`,
      ),
    )
    .limit(1)
  return row ?? null
}

// Only the merchant publication transaction may establish a default price and payee.
export async function syncDefaultOffer(
  tx: DatabaseTransaction,
  productId: string,
  globalPublic?: boolean,
  publish = true,
) {
  const [product] = await tx.select().from(products).where(eq(products.id, productId)).for('update')
  if (!product) throw apiError('PRODUCT_NOT_FOUND', 404)
  const [shop] = await tx.select().from(shops).where(eq(shops.id, product.shopId)).for('share')
  if (!shop) throw apiError('SHOP_NOT_FOUND', 404)
  const current = await lookupDefaultOffer(tx, productId)
  if (current?.shopId && current.shopId !== shop.id) throw apiError('PRODUCT_SHOP_MISMATCH', 409)
  if (!publish && product.status === 'active' && current?.status !== 'active')
    throw apiError('OFFER_PUBLICATION_REQUIRED', 409)
  const sellerUserId = await sellerForShop(tx, shop)
  if (!publish && product.status === 'active' && current?.sellerUserId !== sellerUserId)
    throw apiError('OFFER_PUBLICATION_REQUIRED', 409)
  const visibility =
    globalPublic === undefined
      ? (current?.visibility ?? 'login_required')
      : globalPublic
        ? 'public'
        : 'login_required'
  const status = product.status
  if (current) {
    if (
      current.status === status &&
      current.visibility === visibility &&
      current.sellerUserId === sellerUserId
    )
      return current
    const [saved] = await tx
      .update(commerceOffers)
      .set({ visibility, status, sellerUserId, updatedAt: new Date() })
      .where(eq(commerceOffers.id, current.id))
      .returning()
    if (!saved) throw apiError('OFFER_SAVE_FAILED', 409)
    return saved
  }
  const [offer] = await tx
    .insert(commerceOffers)
    .values({
      productId,
      shopId: shop.id,
      originKind: shop.scopeKind === 'server' ? 'server' : 'user',
      originServerId: shop.serverId,
      sellerUserId,
      allowedSurfaces: shop.scopeKind === 'server' ? ['channel'] : ['channel', 'dm'],
      visibility,
      status,
      metadata: { defaultOffer: true },
    })
    .returning()
  if (!offer) throw apiError('OFFER_SAVE_FAILED', 409)
  return offer
}
