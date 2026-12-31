/** @vitest-environment jsdom */
import { beforeEach, expect, it } from 'vitest'
import { checkoutCart, spaceOrders } from '../../../src/lib/shop-api'
import { fetchApiMock, resetMocks, serverId } from '../_shared/test-helpers'
beforeEach(resetMocks)

it('rejects mixed-shop checkout before submission and propagates invalid list replies', async () => {
  const line = { shopId: 's1', productId: 'p1', quantity: 1, unitPrice: 30 }
  expect(() => checkoutCart([line, { ...line, shopId: 's2' }])).toThrow('CART_SHOP_MISMATCH')
  expect(fetchApiMock).not.toHaveBeenCalled()
  for (const reply of [
    [],
    { orders: [] },
    { items: [], nextOffset: 0 },
    { items: [line], nextOffset: 40 },
  ]) {
    fetchApiMock.mockResolvedValueOnce(reply)
    await expect(spaceOrders(serverId, 'buyer')).rejects.toThrow('INVALID_PAGE')
  }
})
