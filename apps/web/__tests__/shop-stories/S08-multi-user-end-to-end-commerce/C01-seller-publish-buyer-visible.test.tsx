/** @vitest-environment jsdom */
import { beforeEach, expect, it } from 'vitest'
import { writeProduct, spaceProducts } from '../../../src/lib/shop-api'
import { fetchApiMock, resetMocks, serverId } from '../_shared/test-helpers'
beforeEach(resetMocks)

it('publishes a product using the same shop id as its buyer catalog', async () => {
  const draft = { name: 'Item', slug: 'item', status: 'active', basePrice: 49 }
  const active = { id: 'p1', shopId: 's1', ...draft }
  fetchApiMock
    .mockResolvedValueOnce(active)
    .mockResolvedValueOnce({ items: [active], total: 1, nextOffset: null })
  const created = await writeProduct('s1', draft)
  expect(await spaceProducts(serverId)).toEqual([created])
  const [[url, request], [catalog]] = fetchApiMock.mock.calls
  expect([url, request.method, catalog]).toEqual([
    '/api/shops/s1/products',
    'POST',
    '/api/shops/s1/products?limit=100&offset=0',
  ])
  expect(JSON.parse(request.body)).toEqual({ ...draft, idempotencyKey: expect.any(String) })
})
