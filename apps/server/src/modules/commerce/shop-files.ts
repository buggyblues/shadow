import { zValidator } from '@hono/zod-validator'
import { and, desc, eq, sql } from 'drizzle-orm'
import type { Hono } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../bootstrap/services'
import { entitlements, productMedia, products, shopFiles } from '../../db/schema'
import { apiError } from '../../lib/api-error'
import { commandKey, pageQuery } from '../../lib/economy-input'
import { MiB } from '../../lib/workspace-limits'
import { manifestSchema } from '../../lib/workspace-objects'
import { sessionActor } from '../../security/actor'
import {
  type MessageUpload,
  persistPrivateFile,
  receiveMessageFile,
  verifiedFileResponse,
} from '../storage/services/message-files'
import { activeGrant } from './grant-policy'
import { lockMerchant } from './merchant-policy'
import { imageLimit, imageURL, readShopImage, storeImage } from './shop-images'

const limit = 64 * MiB
const params = z.object({ shopId: z.string().uuid() })
const envelope = z.object({ idempotencyKey: commandKey }).strict()
const fields = {
  id: shopFiles.id,
  name: shopFiles.filename,
  size: shopFiles.size,
  createdAt: shopFiles.createdAt,
}

// An upload is an immutable, shop-scoped snapshot. The public product only
// references its identifier. Replacing a file never changes previous purchases.
export function registerShopFiles(h: Hono, container: AppContainer) {
  const path = '/shops/:shopId/files'
  const images = '/shops/:shopId/images'
  const fileParams = params.extend({ fileId: z.string().uuid() })
  h.get(images + '/:fileId', zValidator('param', fileParams), async (c) => {
    const { shopId, fileId } = c.req.valid('param')
    return readShopImage(container, c.get('user').userId, shopId, fileId)
  })
  h.get(
    path,
    zValidator('param', params),
    zValidator(
      'query',
      pageQuery.extend({ purpose: z.enum(['delivery', 'image']).default('delivery') }),
    ),
    async (c) => {
      const { shopId } = c.req.valid('param')
      const { limit, offset, purpose } = c.req.valid('query')
      const actor = sessionActor(c.get('actor'))
      const page = await container.resolve('db').transaction(async (tx) => {
        await lockMerchant(tx, actor, shopId)
        const files = await tx
          .select(fields)
          .from(shopFiles)
          .where(and(eq(shopFiles.shopId, shopId), eq(shopFiles.purpose, purpose)))
          .orderBy(desc(shopFiles.createdAt), desc(shopFiles.id))
          .offset(offset)
          .limit(limit + 1)
        return {
          items: files.slice(0, limit),
          nextOffset: files.length > limit ? offset + limit : null,
        }
      })
      return c.json(page)
    },
  )
  for (const purpose of ['delivery', 'image'] as const) {
    const image = purpose === 'image'
    h.post(image ? images : path, zValidator('param', params), async (c) => {
      const { shopId } = c.req.valid('param')
      const actor = sessionActor(c.get('actor'))
      const user = actor.userId
      const db = container.resolve('db')
      await db.transaction((tx) => lockMerchant(tx, actor, shopId))
      const save = (idempotencyKey: string, upload: MessageUpload) =>
        db.transaction(async (tx) => {
          await lockMerchant(tx, actor, shopId)
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${'shop-upload:' + shopId + ':' + user + ':' + idempotencyKey},0))`,
          )
          const [found] = await tx
            .select({ ...fields, purpose: shopFiles.purpose, manifest: shopFiles.manifest })
            .from(shopFiles)
            .where(
              and(
                eq(shopFiles.shopId, shopId),
                eq(shopFiles.userId, user),
                eq(shopFiles.uploadKey, idempotencyKey),
              ),
            )
            .for('share')
          if (found) {
            const { manifest, purpose: originalPurpose, ...result } = found
            if (
              originalPurpose !== purpose ||
              found.name !== upload.filename ||
              found.size !== upload.entry.bytes ||
              manifestSchema.parse(manifest).entries[0]?.sha256 !== upload.entry.sha256
            )
              throw apiError('IDEMPOTENCY_CONFLICT', 409)
            return result
          }
          const manifest = await persistPrivateFile(tx, user, upload)
          const [result] = await tx
            .insert(shopFiles)
            .values({
              userId: user,
              shopId,
              purpose,
              uploadKey: idempotencyKey,
              filename: upload.filename,
              size: upload.entry.bytes,
              manifest,
            })
            .returning(fields)
          if (!result) throw apiError('SHOP_FILE_UPLOAD_FAILED', 500)
          return result
        })
      const receipt = await receiveMessageFile(
        c.req.raw,
        envelope,
        ({ idempotencyKey }, upload) =>
          image
            ? storeImage(upload, (data) => save(idempotencyKey, data))
            : save(idempotencyKey, upload),
        image ? imageLimit : limit,
      )
      return c.json(image ? { ...receipt, url: imageURL(shopId, receipt.id) } : receipt, 201)
    })
  }
  h.delete(path + '/:fileId', zValidator('param', fileParams), async (c) => {
    const { shopId, fileId } = c.req.valid('param')
    const actor = sessionActor(c.get('actor'))
    await container.resolve('db').transaction(async (tx) => {
      await lockMerchant(tx, actor, shopId)
      const scope = and(
        eq(shopFiles.id, fileId),
        eq(shopFiles.shopId, shopId),
        eq(shopFiles.userId, actor.userId),
      )
      const [file] = await tx
        .select({ id: shopFiles.id })
        .from(shopFiles)
        .where(scope)
        .for('update')
      if (!file) throw apiError('SHOP_FILE_NOT_FOUND', 404)
      const [image] = await tx
        .select({ id: productMedia.id })
        .from(productMedia)
        .where(and(eq(productMedia.type, 'image'), eq(productMedia.url, imageURL(shopId, fileId))))
        .limit(1)
      if (image) throw apiError('SHOP_FILE_IN_USE', 409)
      const ref = JSON.stringify({ resourceType: 'shop_file', resourceId: fileId })
      const option = JSON.stringify({
        resourceType: 'shop_file',
        skuFiles: [{ resourceId: fileId }],
      })
      const [used] = await tx.execute(sql`SELECT 1 FROM ${products} WHERE shop_id=${shopId}
        AND (entitlement_config @> ${ref}::jsonb OR entitlement_config @> jsonb_build_array(${ref}::jsonb)
          OR entitlement_config @> ${option}::jsonb)
        UNION ALL SELECT 1 FROM ${entitlements} WHERE shop_id=${shopId}
          AND resource_type='shop_file' AND resource_id=${fileId} LIMIT 1`)
      if (used) throw apiError('SHOP_FILE_IN_USE', 409)
      await tx.delete(shopFiles).where(scope)
    })
    return c.json({ ok: true })
  })
}

export async function downloadShopFile(
  container: AppContainer,
  userId: string,
  entitlementId: string,
) {
  const db = container.resolve('db')
  const authorized = () =>
    db
      .select({
        owner: shopFiles.userId,
        filename: shopFiles.filename,
        size: shopFiles.size,
        manifest: shopFiles.manifest,
        id: shopFiles.id,
      })
      .from(entitlements)
      .innerJoin(
        shopFiles,
        and(
          eq(shopFiles.shopId, entitlements.shopId),
          eq(shopFiles.purpose, 'delivery'),
          sql`${shopFiles.id}::text = ${entitlements.resourceId}`,
        ),
      )
      .where(
        and(
          eq(entitlements.id, entitlementId),
          eq(entitlements.userId, userId),
          eq(entitlements.resourceType, 'shop_file'),
          eq(entitlements.capability, 'download'),
          activeGrant(),
        ),
      )
      .limit(1)
  const [row] = await authorized()
  if (!row) throw apiError('PAID_FILE_ENTITLEMENT_REQUIRED', 403)
  const response = await verifiedFileResponse(
    row,
    limit,
    false,
    async () => (await authorized())[0]?.id === row.id,
  )
  if (!response) throw apiError('PAID_FILE_ENTITLEMENT_REQUIRED', 403)
  return response
}
