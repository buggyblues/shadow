/** @vitest-environment jsdom */
import { beforeEach, expect, it } from 'vitest'
import { spaceShopId, spaceOrders, spaceProducts } from '../../../src/lib/shop-api'
import { fetchApiMock, resetMocks } from '../_shared/test-helpers'
beforeEach(resetMocks)

it('resolves a Space to its actual shop once before listing products or orders', async () => {
  const space = 'another-space'
  fetchApiMock
    .mockResolvedValueOnce({ id: 'shop-2' })
    .mockResolvedValue({ items: [], total: 0, nextOffset: null })
  expect(await spaceShopId(space)).toBe('shop-2')
  await spaceProducts(space, { status: 'all' })
  await spaceOrders(space, 'buyer')
  expect(fetchApiMock.mock.calls.map(([path]) => path)).toEqual([
    '/api/servers/another-space/shop',
    '/api/shops/shop-2/products?status=all&limit=100&offset=0',
    '/api/orders?shopId=shop-2&limit=100&offset=0',
  ])
})
