import { expect, it, vi } from 'vitest'
import { createMarketplaceCommand } from '../src/commands/marketplace'

const mocks = vi.hoisted(() => ({
  getRentalQuote: vi.fn(),
  createListing: vi.fn(),
  updateListing: vi.fn(),
  terminateContract: vi.fn(),
  signContract: vi.fn(),
  output: vi.fn(),
}))
vi.mock('../src/utils/client.js', () => ({ getClient: () => mocks }))
vi.mock('../src/utils/output.js', () => ({
  output: mocks.output,
  outputError: vi.fn(),
  outputSuccess: vi.fn(),
}))

it('only signs a reviewed quote with explicit consent', async () => {
  const args = ['contracts', 'create', '--listing-id', 'lease', '--hours', '3']
  mocks.getRentalQuote.mockResolvedValue({ quoteId: 'abc', dueNow: 15 })
  await createMarketplaceCommand().parseAsync(args, { from: 'user' })
  expect(mocks.getRentalQuote).toHaveBeenCalledWith('lease', 3)
  expect(mocks.signContract).not.toHaveBeenCalled()
  await createMarketplaceCommand().parseAsync(
    [...args, '--agree-to-terms', '--quote-id', 'abc', '--idempotency-key', 'repeat-key'],
    { from: 'user' },
  )
  expect(mocks.signContract).toHaveBeenCalledWith({
    listingId: 'lease',
    durationHours: 3,
    agreedToTerms: true,
    quoteId: 'abc',
    idempotencyKey: 'repeat-key',
  })
})

it('passes explicit prices including zero, pauses by status and reuses termination keys', async () => {
  const cli = async (...args: string[]) =>
    createMarketplaceCommand().parseAsync(args, { from: 'user' })
  await cli(
    'listings',
    'create',
    '--bot-id',
    'bot',
    '--title',
    'Test',
    '--base-daily-rate',
    '15',
    '--message-fee',
    '0',
    '--listing-status',
    'active',
  )
  expect(mocks.createListing).toHaveBeenCalledWith({
    botId: 'bot',
    title: 'Test',
    baseDailyRate: 15,
    messageFee: 0,
    listingStatus: 'active',
  })
  await cli('listings', 'update', 'lease', '--listing-status', 'paused')
  expect(mocks.updateListing).toHaveBeenCalledWith('lease', { listingStatus: 'paused' })
  await cli('contracts', 'cancel', 'r1', '--idempotency-key', 'close-1234')
  expect(mocks.terminateContract).toHaveBeenCalledWith(
    'r1',
    expect.objectContaining({ idempotencyKey: 'close-1234' }),
  )
})
it('does not sign when consent lacks either identifier', async () => {
  const old = process.exitCode
  mocks.signContract.mockClear()
  try {
    for (const extra of [
      ['--quote-id', 'pricing'],
      ['--idempotency-key', 'order-key'],
    ]) {
      await createMarketplaceCommand().parseAsync(
        [
          'contracts',
          'create',
          '--listing-id',
          'lease',
          '--hours',
          '3',
          '--agree-to-terms',
          ...extra,
        ],
        { from: 'user' },
      )
      expect(process.exitCode).toBe(1)
    }
    expect(mocks.signContract).not.toHaveBeenCalled()
  } finally {
    process.exitCode = old
  }
})
