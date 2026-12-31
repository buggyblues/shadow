import { webcrypto } from 'node:crypto'
import type { BusinessRentalQuote } from '@shadowob/sdk'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useAuthStore } from '../stores/auth.store'
import { fetchApi } from './api'
import {
  marketDirectory,
  myListingsQuery,
  rentalContract,
  rentalContracts,
  rentalQuote,
  signRental,
  terminateRental,
  updateListing,
} from './rental-api'

vi.mock('./api', () => ({ fetchApi: vi.fn() }))
const request = vi.mocked(fetchApi)
const body = (i: number) => JSON.parse(String(request.mock.calls[i]?.[1]?.body))
const quote: BusinessRentalQuote = {
  offer: {
    id: 'listing',
    ownerId: 'owner',
    title: 'Lease',
    skills: [],
    tags: [],
    deviceTier: 'mid_range',
    osType: 'linux',
    softwareTools: [],
    baseDailyRate: 30,
    messageFee: 0,
    depositAmount: 15,
    tokenFeePassthrough: false,
  },
  durationHours: 24,
  ownerTerms: '',
  platformTerms: 'terms',
  platformFeeRate: 500,
  tokenPricePerThousand: 0,
  firstDayFee: 2,
  dueNow: 47,
  quoteId: 'a'.repeat(64),
}
beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto)
  sessionStorage.clear()
  useAuthStore.setState({
    user: {
      id: 'tenant',
      username: 't',
      displayName: null,
      email: 't@example.test',
      avatarUrl: null,
    },
  })
  request.mockReset()
})
afterEach(() => {
  sessionStorage.clear()
  useAuthStore.setState({ user: null })
  vi.unstubAllGlobals()
})
it('uses public Bot discovery and the separate owner collection including private drafts', async () => {
  const bots = [{ ...quote.offer, bot: { id: 'identity' } }]
  request.mockResolvedValueOnce({ bots, shops: [], communities: [] })
  await expect(marketDirectory('C++')).resolves.toMatchObject({ bots })
  expect(request.mock.calls[0]?.[0]).toBe('/api/discover/business?limit=24&q=C%2B%2B')
  const draft = { id: 'draft', listingStatus: 'draft', baseDailyRate: 0, depositAmount: 0 }
  request
    .mockResolvedValueOnce({ items: [draft], nextOffset: 1 })
    .mockResolvedValueOnce({ items: [quote.offer], nextOffset: null })
  await expect(myListingsQuery.queryFn({ signal: new AbortController().signal })).resolves.toEqual([
    draft,
    quote.offer,
  ])
  expect(request.mock.calls[2]?.[0]).toBe('/api/marketplace/my-listings?limit=100&offset=1')
  request.mockResolvedValue({})
  await updateListing('listing', { listingStatus: 'paused' })
  expect(request.mock.calls[3]).toEqual([
    '/api/marketplace/listings/listing',
    { method: 'PUT', body: JSON.stringify({ listingStatus: 'paused' }) },
  ])
  await updateListing('listing', { botId: null, availableFrom: null, availableUntil: null })
  expect(body(4)).toEqual({ botId: null, availableFrom: null, availableUntil: null })
})
it('binds consent to the quote, duration and listing and reuses lost acknowledgements', async () => {
  request.mockResolvedValueOnce(quote)
  expect(await rentalQuote('listing', 24)).toEqual(quote)
  expect(request.mock.calls[0]?.[0]).toBe(
    '/api/marketplace/listings/listing/quote?durationHours=24',
  )
  for (const invalid of [
    signRental('listing', 24, quote, null),
    signRental('other', 24, quote, quote.quoteId),
    signRental('listing', 12, quote, quote.quoteId),
    signRental('listing', 24, { ...quote, quoteId: 'b'.repeat(64) }, quote.quoteId),
  ])
    await expect(invalid).rejects.toThrow('RENTAL_QUOTE_REQUIRED')
  expect(request).toHaveBeenCalledTimes(1)
  request.mockRejectedValueOnce(Error('response lost')).mockResolvedValue({ id: 'lease' })
  await expect(signRental('listing', 24, quote, quote.quoteId)).rejects.toThrow('response lost')
  await expect(signRental('listing', 24, quote, quote.quoteId)).resolves.toEqual({ id: 'lease' })
  expect(body(1)).toEqual({
    listingId: 'listing',
    durationHours: 24,
    quoteId: quote.quoteId,
    agreedToTerms: true,
    idempotencyKey: expect.any(String),
  })
  expect(body(2)).toEqual(body(1))
  expect(request.mock.calls[2]?.[0]).toBe('/api/marketplace/contracts')
})
it('reads role pages and contract envelopes, and terminates with its own command identity', async () => {
  const contract = { id: 'lease', botUserId: 'identity', effective: true }
  request
    .mockResolvedValueOnce({ items: [contract], nextOffset: null })
    .mockResolvedValueOnce({ contract, reports: [] })
  expect(await rentalContracts('tenant')).toEqual([contract])
  expect(request.mock.calls[0]?.[0]).toBe(
    '/api/marketplace/contracts?role=tenant&limit=100&offset=0',
  )
  expect(await rentalContract(contract.id)).toEqual(contract)
  request.mockResolvedValueOnce({ contract: { ...contract, id: 'another' } })
  await expect(rentalContract(contract.id)).rejects.toThrow('INVALID_RENTAL_CONTRACT')
  request.mockResolvedValueOnce({ ...contract, effective: false })
  await terminateRental(contract.id, 'done')
  expect(request.mock.calls[3]?.[0]).toBe('/api/marketplace/contracts/lease/terminate')
  expect(body(3)).toEqual({ reason: 'done', idempotencyKey: expect.any(String) })
})
