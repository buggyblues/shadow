import { webcrypto } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAuthStore } from '../stores/auth.store'
import { fetchApi } from './api'
import { createRechargeIntent, verifyRecharge } from './recharge-api'
import { commerceCommand } from './commerce-command'
import {
  buyCard,
  buyProduct,
  checkoutCart,
  changeQuantity,
  updateOrder,
  buyerAction,
  walletHistory,
} from './shop-api'
import { queryClient } from './query-client'
vi.mock('./api', () => ({ fetchApi: vi.fn() }))

const request = vi.mocked(fetchApi)
function signIn(id: string) {
  useAuthStore.setState({
    user: { id, username: id, email: id + '@example.test', avatarUrl: null, displayName: null },
  })
}
const line = { productId: 'book', quantity: 2, unitPrice: 120, shopId: 'shop', skuId: 'red' }
const body = (index: number) => JSON.parse(String(request.mock.calls[index]![1]?.body))
beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto)
  sessionStorage.clear()
  request.mockReset()
  signIn('buyer')
})
afterEach(() => {
  vi.unstubAllGlobals()
  sessionStorage.clear()
  queryClient.clear()
  useAuthStore.setState({ user: null })
})
describe('confirmed economic commands', () => {
  it('replays a lost acknowledgement once and retires the key only after a receipt', async () => {
    request.mockRejectedValueOnce(new Error('reply lost')).mockResolvedValue({ id: 'order' })
    const first = checkoutCart([line])
    const duplicate = checkoutCart([{ ...line }])
    expect(duplicate).toBe(first)
    await expect(first).rejects.toThrow('reply lost')
    expect(request).toHaveBeenCalledTimes(1)
    expect(body(0)).toEqual({
      expectedAmount: 240,
      items: [{ productId: 'book', quantity: 2, skuId: 'red' }],
      idempotencyKey: expect.any(String),
    })
    expect(sessionStorage.length).toBe(1)
    expect(sessionStorage.key(0)).toMatch(/^pending-command:[a-f0-9]{64}$/)
    expect(sessionStorage.getItem(sessionStorage.key(0)!)).toBe(body(0).idempotencyKey)
    await checkoutCart([line])
    expect(body(1)).toEqual(body(0))
    expect(sessionStorage.length).toBe(0)
    await checkoutCart([line])
    expect(body(2).idempotencyKey).not.toBe(body(1).idempotencyKey)
  })
  it('binds retries to the account, route, amount and sorted object fields', async () => {
    request.mockRejectedValue(new Error('connection'))
    const send = async (url: string, input: object) => {
      await expect(commerceCommand(url, input)).rejects.toThrow('connection')
      return body(request.mock.calls.length - 1).idempotencyKey
    }
    const url = '/api/shops/shop/orders'
    const input = { shippingAddress: { name: 'Customer', address: 'Private' }, expectedAmount: 30 }
    const first = await send(url, input)
    expect(
      await send(url, {
        expectedAmount: 30,
        shippingAddress: { address: 'Private', name: 'Customer' },
      }),
    ).toBe(first)
    expect(await send(url, { ...input, expectedAmount: 40 })).not.toBe(first)
    expect(await send('/api/shops/another/orders', input)).not.toBe(first)
    signIn('other')
    expect(await send(url, input)).not.toBe(first)
    expect(JSON.stringify(sessionStorage)).not.toContain('Private')
    const switching = commerceCommand(url, { expectedAmount: 50 })
    signIn('third')
    await expect(switching).rejects.toThrow('USER_SESSION_REQUIRED')
    expect(request).toHaveBeenCalledTimes(5)
  })
  it('carries confirmed prices on message and product purchases', async () => {
    request.mockResolvedValue({})
    await buyCard('msg', 'card', { expectedAmount: 85, skuId: 'edition' })
    await buyProduct({ id: 'product', shopId: 'shop', basePrice: 120 })
    expect(request.mock.calls.map(([url, opts]) => [url, opts?.method])).toEqual([
      ['/api/messages/msg/commerce-cards/card/purchase', 'POST'],
      ['/api/shops/shop/products/product/purchase', 'POST'],
    ])
    expect(body(0)).toEqual({
      skuId: 'edition',
      expectedAmount: 85,
      idempotencyKey: expect.any(String),
    })
    expect(body(1)).toEqual({ expectedAmount: 120, idempotencyKey: expect.any(String) })
  })
  it('updates the selected cart entry and uses seller and buyer state transitions', async () => {
    queryClient.setQueryData(['shop', 'space'], { id: 'shop' })
    request.mockResolvedValue({})
    await changeQuantity('space', 'entry', 3)
    await updateOrder('space', 'order', { status: 'shipped', trackingNo: 'track' })
    await buyerAction('order', 'complete')
    await buyerAction('second', 'cancel')
    expect(request.mock.calls.map(([url, opts]) => [url, opts?.method])).toEqual([
      ['/api/servers/space/shop/cart/entry', 'PUT'],
      ['/api/shops/shop/orders/order/status', 'PUT'],
      ['/api/orders/order/complete', 'POST'],
      ['/api/orders/second/cancel', 'POST'],
    ])
    expect(body(0)).toEqual({ quantity: 3 })
    expect(body(1)).toEqual({ status: 'shipped', trackingNo: 'track' })
  })
  it('keeps recharge intent retries stable and never treats a pending, reversed or mismatched payment as credit', async () => {
    const input = {
      paymentIntentId: 'pi_owned',
      orderNo: 'invoice',
      shrimpCoins: 1000,
      usdCents: 1000,
    }
    const paid = {
      userId: 'buyer',
      orderNo: 'invoice',
      paidAt: '2026-01-01T00:00:00Z',
      status: 'succeeded',
      shrimpCoinAmount: 1000,
      usdAmount: 1000,
      refundedAmount: 0,
      chargebackAmount: 0,
      heldCoins: 0,
    }
    request
      .mockRejectedValueOnce(Error('lost'))
      .mockResolvedValueOnce({ paymentIntentId: input.paymentIntentId })
    await expect(createRechargeIntent('1000', 9)).rejects.toThrow('lost')
    await createRechargeIntent('1000', 99)
    expect(body(0)).toEqual({ tier: '1000', idempotencyKey: expect.any(String) })
    expect(body(1)).toEqual(body(0))
    for (const change of [
      { userId: 'other' },
      { usdAmount: 9 },
      { orderNo: 'other' },
      { shrimpCoinAmount: 7 },
    ]) {
      request.mockResolvedValueOnce({ ...paid, ...change })
      await expect(verifyRecharge(input)).rejects.toThrow('RECHARGE_PAYMENT_MISMATCH')
    }
    for (const change of [
      { status: 'cancelled' },
      { status: 'failed' },
      { refundedAmount: 1 },
      { paidAt: null },
      { chargebackAmount: 1 },
      { heldCoins: 1 },
    ]) {
      request.mockResolvedValueOnce({ ...paid, ...change })
      await expect(verifyRecharge(input)).resolves.toBe('unsettled')
    }
    request.mockResolvedValueOnce({ ...paid, status: 'processing' }).mockResolvedValueOnce(paid)
    await expect(verifyRecharge(input)).resolves.toBe('pending')
    await expect(verifyRecharge(input)).resolves.toBe('credited')
    for (const [path, opts] of request.mock.calls.slice(2)) {
      expect(path).toBe('/api/v1/recharge/confirm')
      expect(JSON.parse(String(opts?.body))).toEqual({ paymentIntentId: 'pi_owned' })
    }
  })
  it('reads wallet entries, total and continuation in one request', async () => {
    const page = { items: [{ id: 'tx' }], total: 3, nextOffset: 2 }
    request.mockResolvedValue(page)
    expect(await walletHistory('income', 1, 1)).toEqual(page)
    expect(request.mock.calls).toEqual([
      ['/api/wallet/transactions?audience=consumer&direction=income&limit=1&offset=1'],
    ])
  })
})
