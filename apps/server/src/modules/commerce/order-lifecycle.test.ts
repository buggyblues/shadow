import { describe, it, expect, vi } from 'vitest'
import { OrderService } from './order-lifecycle'

describe('order reads', () => {
  function services() {
    const orderDao = {
      list: vi.fn().mockResolvedValue([{ id: 'first' }, { id: 'lookahead' }]),
      withItems: vi.fn().mockImplementation(async (rows) => rows),
      findById: vi.fn().mockResolvedValue({ id: 'order', buyerId: 'buyer', shopId: 'store' }),
      getItems: vi.fn(),
    }
    const requireShopManager = vi.fn().mockRejectedValue(new Error('Forbidden'))
    const service = new OrderService({
      orderDao,
      shopScopeService: { requireShopManager },
    } as never)
    return { service, orderDao, requireShopManager }
  }
  it('uses the authenticated buyer, loads only returned lines and preserves the query offset', async () => {
    const { service, orderDao, requireShopManager } = services()
    const buyer = { kind: 'buyer' as const, userId: 'buyer', shopId: 'store' }
    const page = await service.listOrders(buyer, { limit: 1, offset: 3, status: 'paid' })
    expect(orderDao.list).toHaveBeenCalledWith(buyer, { limit: 2, offset: 3, status: 'paid' })
    expect(orderDao.withItems).toHaveBeenCalledWith([{ id: 'first' }])
    expect(page).toEqual({ items: [{ id: 'first' }], nextOffset: 4 })
    expect(requireShopManager).not.toHaveBeenCalled()
  })
  it('verifies the actual shop before reading merchant sales or another buyer’s order lines', async () => {
    const { service, orderDao, requireShopManager } = services()
    await expect(
      service.listOrders(
        { kind: 'merchant', userId: 'other', shopId: 'store' },
        { limit: 10, offset: 0 },
      ),
    ).rejects.toThrow('Forbidden')
    await expect(service.getOrderDetail('order', 'other')).rejects.toThrow('Forbidden')
    expect(requireShopManager.mock.calls).toEqual([
      ['store', 'other'],
      ['store', 'other'],
    ])
    expect(orderDao.list).not.toHaveBeenCalled()
    expect(orderDao.getItems).not.toHaveBeenCalled()
  })
})
