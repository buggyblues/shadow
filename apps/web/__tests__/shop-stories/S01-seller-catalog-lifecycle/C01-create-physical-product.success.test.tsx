/** @vitest-environment jsdom */
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it } from 'vitest'
import { ShopAdmin } from '../../../src/components/shop/shop-admin'
import { fetchApiMock, renderWithQuery, resetMocks, serverId } from '../_shared/test-helpers'

describe('S01/C01 create physical product success', () => {
  beforeEach(() => resetMocks())

  it('创建实物商品应调用 POST /api/shops/s1/products', async () => {
    fetchApiMock.mockImplementation((path: string, options?: RequestInit) => {
      if (
        String(path).includes('/shop/categories') &&
        (!options?.method || options.method === 'GET')
      )
        return Promise.resolve([])
      if (
        String(path).includes('/api/shops/s1/products') &&
        (!options?.method || options.method === 'GET')
      )
        return Promise.resolve({ nextOffset: null, items: [], total: 0 })
      if (String(path).includes('/api/shops/s1/products') && options?.method === 'POST')
        return Promise.resolve({ id: 'p-new' })
      return Promise.resolve({})
    })
    renderWithQuery(<ShopAdmin serverId={serverId} onBack={() => {}} />)
    await userEvent.click(await screen.findByRole('button', { name: '添加商品' }))
    await userEvent.type(await screen.findByLabelText('商品名称 (必填)'), '实物商品A')
    await userEvent.click(screen.getByRole('button', { name: '保存更改' }))
    await waitFor(() => {
      const call = fetchApiMock.mock.calls.find(
        (c) => String(c[0]).includes('/api/shops/s1/products') && c[1]?.method === 'POST',
      )
      expect(call).toBeTruthy()
      const body = JSON.parse(String(call?.[1]?.body)) as { type: string }
      expect(body.type).toBe('physical')
    })
  })
})
