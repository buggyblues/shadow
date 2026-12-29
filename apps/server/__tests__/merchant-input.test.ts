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
