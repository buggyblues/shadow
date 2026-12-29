import { expect, it, vi } from 'vitest'
import { createCommerceCommand } from '../src/commands/commerce'
import { createShopCommand } from '../src/commands/shop'
const client = vi.hoisted(() => ({
  purchaseCommerceOffer: vi.fn(),
  purchaseMessageCommerceCard: vi.fn(),
  buyProduct: vi.fn(),
}))
vi.mock('../src/utils/client.js', () => ({ getClient: () => client }))
vi.mock('../src/utils/output.js', () => ({ output: vi.fn(), outputError: vi.fn() }))

it('carries explicit price, consent and retry key on each purchase path', async () => {
  const flags = ['--expected-amount', '120', '--idempotency-key', 'retry-order-1', '--auto-renew']
  const body = { expectedAmount: 120, idempotencyKey: 'retry-order-1', autoRenew: true }
  await createCommerceCommand().parseAsync(
    ['offers', 'purchase', 'offer', '--destination-id', 'dm', ...flags],
    { from: 'user' },
  )
  expect(client.purchaseCommerceOffer).toHaveBeenCalledWith(
    'offer',
    expect.objectContaining({ ...body, destinationKind: 'channel', destinationId: 'dm' }),
  )
  await createCommerceCommand().parseAsync(['cards', 'purchase', 'message', 'card', ...flags], {
    from: 'user',
  })
  expect(client.purchaseMessageCommerceCard).toHaveBeenCalledWith(
    'message',
    'card',
    expect.objectContaining(body),
  )
  await createShopCommand().parseAsync(['products', 'purchase', 'shop', 'product', ...flags], {
    from: 'user',
  })
  expect(client.buyProduct).toHaveBeenCalledWith('shop', 'product', expect.objectContaining(body))
})
it.each([
  '0',
  '12.7',
  '1e2',
  '120x',
  '2147483648',
])('rejects invalid amount %s before a debit', async (value) => {
  client.purchaseCommerceOffer.mockClear()
  const command = createCommerceCommand()
  const purchase = command.commands
    .find((c) => c.name() === 'offers')!
    .commands.find((c) => c.name() === 'purchase')!
  purchase.exitOverride().configureOutput({ writeErr: () => {} })
  await expect(
    purchase.parseAsync(
      ['offer', '--expected-amount', value, '--idempotency-key', 'retry-order-1'],
      { from: 'user' },
    ),
  ).rejects.toThrow()
  expect(client.purchaseCommerceOffer).not.toHaveBeenCalled()
})
