import { readFile } from 'node:fs/promises'
import { and, eq, inArray } from 'drizzle-orm'
import type { AppContainer } from '../../bootstrap/services'
import type { DatabaseTransaction } from '../../db'
import { productMedia, products, shopFiles } from '../../db/schema'
import { apiError } from '../../lib/api-error'
import { MiB } from '../../lib/workspace-limits'
import { spool } from '../../lib/workspace-transfer'
import { type MessageUpload, verifiedFileResponse } from '../storage/services/message-files'
import { UUID_RE } from './shared'

export const imageLimit = 8 * MiB
const prefix = '/api/v1/business/shops/'
export const imageURL = (shopId: string, id: string) => prefix + shopId + '/images/' + id

// Never expose the uploaded bytes, arbitrary SVG, EXIF or an existing private
// attachment as gallery content. Decode and flatten a single bounded frame.
export async function storeImage<T>(
  upload: MessageUpload,
  save: (image: MessageUpload) => Promise<T>,
) {
  const raw = await readFile(upload.file)
  const expected =
    raw.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
      ? 'png'
      : raw[0] === 0xff && raw[1] === 0xd8 && raw[2] === 0xff
        ? 'jpeg'
        : raw.subarray(0, 4).toString() === 'RIFF' && raw.subarray(8, 12).toString() === 'WEBP'
          ? 'webp'
          : null
  if (!expected) throw apiError('INVALID_SHOP_IMAGE', 415)
  const { default: sharp } = await import('sharp')
  let bytes: Buffer
  try {
    const input = sharp(raw, { limitInputPixels: 25000000 })
    if ((await input.metadata()).format !== expected) throw new Error()
    bytes = await input
      .rotate()
      .resize(1920, 1920, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 86 })
      .toBuffer()
  } catch {
    throw apiError('INVALID_SHOP_IMAGE', 415)
  }
  if (bytes.length > imageLimit) throw apiError('ATTACHMENT_TOO_LARGE', 413)
  return spool(new Blob([new Uint8Array(bytes)]).stream(), (file, size, sha256) =>
    save({
      filename: upload.filename,
      contentType: 'image/webp',
      file,
      entry: { name: 'attachment', sha256, bytes: size, binary: true },
    }),
  )
}

type ProductMedia = ReadonlyArray<{ url: string; type: string }>
export function galleryIds(shopId: string, media: ProductMedia) {
  const ids = new Set<string>()
  for (const item of media) {
    if (!item.url.startsWith(prefix)) continue
    const id = item.url.slice(item.url.lastIndexOf('/') + 1)
    if (
      item.type !== 'image' ||
      !UUID_RE.test(id) ||
      id !== id.toLowerCase() ||
      item.url !== imageURL(shopId, id)
    )
      throw apiError('INVALID_SHOP_IMAGE', 400)
    ids.add(id)
  }
  return [...ids]
}

// Take the same row locks as deletion for unpublished drafts. An edit
// racing a file removal must either keep the image or fail in its entirety.
export async function requireShopImages(
  tx: DatabaseTransaction,
  shopId: string,
  media: ProductMedia,
) {
  const ids = galleryIds(shopId, media)
  if (!ids.length) return
  const files = await tx
    .select({ id: shopFiles.id })
    .from(shopFiles)
    .where(
      and(eq(shopFiles.shopId, shopId), eq(shopFiles.purpose, 'image'), inArray(shopFiles.id, ids)),
    )
    .orderBy(shopFiles.id)
    .for('share')
  if (files.length !== ids.length) throw apiError('INVALID_SHOP_IMAGE', 400)
}

export async function readShopImage(
  container: AppContainer,
  user: string,
  shopId: string,
  id: string,
) {
  const db = container.resolve('db')
  const scope = container.resolve('shopScopeService')
  const available = async () => {
    await scope.requireVisibleShop(shopId, user)
    const [visible] = await db
      .select({ id: productMedia.id })
      .from(productMedia)
      .innerJoin(products, eq(productMedia.productId, products.id))
      .where(
        and(
          eq(products.shopId, shopId),
          eq(products.status, 'active'),
          eq(productMedia.type, 'image'),
          eq(productMedia.url, imageURL(shopId, id)),
        ),
      )
      .limit(1)
    return !!visible || !!(await scope.requireShopManager(shopId, user).catch(() => null))
  }
  const missing = () => apiError('SHOP_IMAGE_NOT_FOUND', 404)
  if (!(await available())) throw missing()
  const [row] = await db
    .select({
      owner: shopFiles.userId,
      filename: shopFiles.filename,
      size: shopFiles.size,
      manifest: shopFiles.manifest,
    })
    .from(shopFiles)
    .where(and(eq(shopFiles.shopId, shopId), eq(shopFiles.id, id), eq(shopFiles.purpose, 'image')))
  if (!row) throw missing()
  const reply = await verifiedFileResponse(row, imageLimit, false, available)
  if (!reply) throw missing()
  reply.headers.set('Content-Type', 'image/webp')
  reply.headers.set('Content-Disposition', 'inline')
  reply.headers.set('Cross-Origin-Resource-Policy', 'same-origin')
  return reply
}
