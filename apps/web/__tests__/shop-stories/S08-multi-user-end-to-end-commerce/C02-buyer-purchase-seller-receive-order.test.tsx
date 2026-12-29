/** @vitest-environment jsdom */
import { beforeEach, expect, it } from 'vitest'
import { checkout, spaceOrders } from '../../../src/lib/shop-api'
import { fetchApiMock, resetMocks, serverId } from '../_shared/test-helpers'
beforeEach(resetMocks)

it('sends checkout to the named shop and keeps buyer and merchant reads separate', async () => {
  const order = { id: 'o1', status: 'paid', shopId: 's1' }
  fetchApiMock.mockResolvedValueOnce(order).mockResolvedValue({ items: [order], nextOffset: null })
  const input = { items: [{ productId: 'p1', quantity: 2 }], expectedAmount: 250 }
  expect(await checkout({ ...input, shopId: 's1' })).toEqual(order)
  expect(await spaceOrders(serverId, 'buyer', 'paid')).toEqual([order])
  expect(await spaceOrders(serverId, 'merchant', 'paid')).toEqual([order])
  const [[url, request], [buyer], [seller]] = fetchApiMock.mock.calls
  expect([url, request.method, buyer, seller]).toEqual([
    '/api/shops/s1/orders',
    'POST',
    '/api/orders?shopId=s1&status=paid&limit=100&offset=0',
    '/api/shops/s1/orders?status=paid&limit=100&offset=0',
  ])
  expect(JSON.parse(request.body)).toEqual({ ...input, idempotencyKey: expect.any(String) })
})
