/** @vitest-environment jsdom */
import { beforeEach, expect, it } from 'vitest'
import { spaceProduct } from '../../../src/lib/shop-api'
import { fetchApiMock, resetMocks, serverId } from '../_shared/test-helpers'
beforeEach(resetMocks)

it('prevents checkout of a deep-linked product from a different Space', async () => {
  const product = { id: 'p1', shopId: 's1', skus: [], media: [] }
  fetchApiMock.mockResolvedValueOnce({ ...product, shopId: 's2' }).mockResolvedValueOnce(product)
  await expect(spaceProduct(serverId, 'p1')).rejects.toThrow('PRODUCT_NOT_FOUND')
  expect(await spaceProduct(serverId, 'p1')).toEqual(product)
  expect(fetchApiMock.mock.calls.map(([path]) => path)).toEqual([
    '/api/products/p1',
    '/api/products/p1',
  ])
})
