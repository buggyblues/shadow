import type {
  BusinessCreateRentalListing,
  BusinessMarketplace,
  BusinessOwnedRentalListing,
  BusinessRentalContract,
  BusinessRentalDetails,
  BusinessRentalQuote,
  BusinessUpdateRentalListing,
} from '@shadowob/sdk'
import { fetchApi } from './api'
import { allItems, queryPath } from './api-pages'
import { commerceCommand } from './commerce-command'

const listingPath = (id: string) => `/api/marketplace/listings/${encodeURIComponent(id)}`
const contractPath = (id: string) => `/api/marketplace/contracts/${encodeURIComponent(id)}`

export const myListingsQuery = {
  queryKey: ['marketplace', 'my-listings'],
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    allItems<BusinessOwnedRentalListing>('/api/marketplace/my-listings', {}, signal),
}

export const rentalContracts = (role: 'owner' | 'tenant', signal?: AbortSignal) =>
  allItems<BusinessRentalContract>('/api/marketplace/contracts', { role }, signal)

export async function rentalContract(id: string, signal?: AbortSignal) {
  const { contract } = await fetchApi<BusinessRentalDetails>(contractPath(id), { signal })
  if (contract?.id !== id) throw Error('INVALID_RENTAL_CONTRACT')
  return contract
}

export const terminateRental = (id: string, reason: string) =>
  commerceCommand<BusinessRentalContract>(contractPath(id) + '/terminate', { reason })

export const createListing = (data: BusinessCreateRentalListing) =>
  fetchApi<BusinessOwnedRentalListing>('/api/marketplace/listings', {
    method: 'POST',
    body: JSON.stringify(data),
  })

export const updateListing = (id: string, data: BusinessUpdateRentalListing) =>
  fetchApi<BusinessOwnedRentalListing>(listingPath(id), {
    method: 'PUT',
    body: JSON.stringify(data),
  })

export const rentalQuote = (id: string, durationHours: number, signal?: AbortSignal) =>
  fetchApi<BusinessRentalQuote>(queryPath(listingPath(id) + '/quote', { durationHours }), {
    signal,
    cache: 'no-store',
  })

export function signRental(
  listingId: string,
  durationHours: number,
  quote: BusinessRentalQuote | undefined,
  acceptedQuoteId: string | null,
) {
  // Consent applies to exactly the displayed terms, including after a background refetch.
  if (
    !quote?.quoteId ||
    quote.quoteId !== acceptedQuoteId ||
    quote.offer?.id !== listingId ||
    quote.durationHours !== durationHours ||
    !Number.isSafeInteger(durationHours) ||
    durationHours < 1 ||
    durationHours > 8760 ||
    !Number.isSafeInteger(quote.dueNow) ||
    quote.dueNow < 0 ||
    !quote.platformTerms ||
    typeof quote.ownerTerms !== 'string'
  ) {
    return Promise.reject(Error('RENTAL_QUOTE_REQUIRED'))
  }
  return commerceCommand<BusinessRentalContract>('/api/marketplace/contracts', {
    listingId,
    durationHours,
    quoteId: quote.quoteId,
    agreedToTerms: true,
  })
}

export async function marketDirectory(q: string, signal?: AbortSignal) {
  const result = await fetchApi<BusinessMarketplace>(
    queryPath('/api/discover/business', { limit: 24, q }),
    { signal },
  )
  const communities = result.communities.flatMap((space) => {
    if (!space.id || !space.name || space.isPublic === false) return []
    return [
      {
        id: space.id,
        name: space.name,
        slug: space.slug ?? null,
        description: space.description ?? null,
        memberCount: space.memberCount ?? 0,
        heatScore: space.heatScore ?? 0,
        isPublic: space.isPublic,
        iconUrl: space.iconUrl ?? null,
        bannerUrl: space.bannerUrl ?? null,
      },
    ]
  })
  return { bots: result.bots, shops: result.shops, communities }
}
export type MarketCommunity = Awaited<ReturnType<typeof marketDirectory>>['communities'][number]
