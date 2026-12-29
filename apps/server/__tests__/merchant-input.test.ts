import { expect, it } from 'vitest'
import {
  createProductSchema,
  updateProductSchema,
} from '../src/modules/commerce/validation/shop.schema'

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
