import { expect, it } from 'vitest'
import { resolveProductEntitlementResource } from '../src/modules/commerce/services/entitlement-resource'
import { galleryIds, imageURL } from '../src/modules/commerce/shop-images'
import {
  createProductSchema,
  updateProductSchema,
} from '../src/modules/commerce/validation/shop.schema'

it('maps only named file overrides and rejects ambiguous delivery instructions', () => {
  const file = {
    skuCode: 'pro',
    resourceId: 'cbae6a12-73cc-42ec-b8b0-9fdae4a45e68',
    privilegeDescription: 'Bonus',
  }
  const grant = {
    resourceType: 'shop_file',
    resourceId: '8388da52-87db-4f0d-83bf-2f5116596688',
    capability: 'download',
    skuFiles: [file],
  }
  const valid = (entitlementConfig: unknown) =>
    updateProductSchema.safeParse({ entitlementConfig }).success
  expect(valid(grant)).toBe(true)
  expect(valid({ ...grant, resourceType: 'service' })).toBe(false)
  expect(valid({ ...grant, skuFiles: [file, file] })).toBe(false)
  expect(valid({ ...grant, skuFiles: [{ ...file, resourceId: 'wrong' }] })).toBe(false)
  expect(valid([grant])).toBe(false)
  const item = { id: 'item', entitlementConfig: grant }
  expect(resolveProductEntitlementResource(item, undefined, 'pro')).toMatchObject({
    resourceId: file.resourceId,
    config: { privilegeDescription: 'Bonus' },
  })
  expect(resolveProductEntitlementResource(item, undefined, 'other')?.resourceId).toBe(
    grant.resourceId,
  )
  expect(resolveProductEntitlementResource(item)?.resourceId).toBe(grant.resourceId)
})

it('applies product defaults only on creation and preserves explicit clearing on edits', () => {
  expect(createProductSchema.parse({ name: 'Photo', slug: 'photo' })).toMatchObject({
    type: 'physical',
    billingMode: 'one_time',
    basePrice: 0,
    tags: [],
    specNames: [],
    status: 'draft',
  })
  expect(updateProductSchema.parse({ name: 'Album' })).toEqual({ name: 'Album' })
  const patch = { basePrice: 0, globalPublic: false, tags: [], description: null }
  expect(updateProductSchema.parse(patch)).toEqual(patch)
})

it('allows shop downloads only by immutable upload id, including in draft bundles', () => {
  const grant = {
    resourceType: 'shop_file',
    resourceId: '8388da52-87db-4f0d-83bf-2f5116596688',
    capability: 'download',
  }
  const valid = (config: unknown) =>
    updateProductSchema.safeParse({ entitlementConfig: config }).success
  expect(valid(grant)).toBe(true)
  expect(valid({ ...grant, resourceId: '/private/other/file' })).toBe(false)
  expect(valid({ ...grant, resourceId: undefined })).toBe(false)
  expect(valid([grant, { ...grant, capability: 'use' }])).toBe(false)
  expect(valid({ resourceType: 'service' })).toBe(true)
})

it('accepts only canonical, same-store image paths without reinterpreting other media', () => {
  const shop = '20da50b6-69b4-46dc-8103-4f98397f34af'
  const id = 'ae96f50f-beba-4700-8279-4bfa10e019d6'
  const hero = { type: 'image', url: imageURL(shop, id) }
  expect(galleryIds(shop, [hero, hero, { type: 'video', url: '/clip.mp4' }])).toEqual([id])
  for (const bad of [
    { ...hero, url: imageURL(id, id) },
    { ...hero, url: hero.url + '?q=1' },
    { ...hero, type: 'video' },
    { ...hero, url: imageURL(shop, '../' + id) },
  ]) {
    expect(() => galleryIds(shop, [hero, bad])).toThrow('INVALID_SHOP_IMAGE')
  }
})
