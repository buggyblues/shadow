/** @vitest-environment jsdom */
import { beforeEach, expect, it } from 'vitest'
import { spaceProducts } from '../../../src/lib/shop-api'
import { fetchApiMock, resetMocks, serverId } from '../_shared/test-helpers'
beforeEach(resetMocks)

it('encodes a Space category once and follows its complete product page', async () => {
  fetchApiMock
    .mockResolvedValueOnce({ items: [{ id: 'p1' }], total: 2, nextOffset: 1 })
    .mockResolvedValueOnce({ items: [{ id: 'p2' }], total: 2, nextOffset: null })
  const products = await spaceProducts(serverId, { categoryId: 'c1' })
  expect(products.map((p) => p.id)).toEqual(['p1', 'p2'])
  expect(fetchApiMock.mock.calls.map(([path]) => path)).toEqual([
    '/api/shops/s1/products?categoryId=c1&limit=100&offset=0',
    '/api/shops/s1/products?categoryId=c1&limit=100&offset=1',
  ])
})
