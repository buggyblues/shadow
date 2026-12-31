import { describe, expectTypeOf, it } from 'vitest'
import type { ShadowClient } from '../../sdk/src/client'

/**
 * Type checking tests - these verify that our CLI commands
 * use SDK methods with correct signatures
 *
 * These tests compile-time check the method signatures
 */
describe('SDK Method Signatures', () => {
  it('should have correct dms method signatures', () => {
    expectTypeOf<ShadowClient['listDirectChannels']>().toEqualTypeOf<() => Promise<unknown>>()
    expectTypeOf<ShadowClient['createDirectChannel']>().toEqualTypeOf<
      (userId: string) => Promise<unknown>
    >()
    expectTypeOf<ShadowClient['getMessages']>().toEqualTypeOf<
      (channelId: string, limit?: number, cursor?: string) => Promise<unknown>
    >()
    expectTypeOf<ShadowClient['sendMessage']>().toEqualTypeOf<
      (channelId: string, content: string) => Promise<unknown>
    >()
  })

  it('should have correct friends method signatures', () => {
    expectTypeOf<ShadowClient['listFriends']>().toEqualTypeOf<() => Promise<unknown>>()
    expectTypeOf<ShadowClient['sendFriendRequest']>().toEqualTypeOf<
      (userId: string) => Promise<unknown>
    >()
    expectTypeOf<ShadowClient['acceptFriendRequest']>().toEqualTypeOf<
      (requestId: string) => Promise<unknown>
    >()
    expectTypeOf<ShadowClient['rejectFriendRequest']>().toEqualTypeOf<
      (requestId: string) => Promise<unknown>
    >()
    expectTypeOf<ShadowClient['removeFriend']>().toEqualTypeOf<
      (friendshipId: string) => Promise<unknown>
    >()
    expectTypeOf<ShadowClient['listPendingFriendRequests']>().toEqualTypeOf<
      () => Promise<unknown>
    >()
    expectTypeOf<ShadowClient['listSentFriendRequests']>().toEqualTypeOf<() => Promise<unknown>>()
  })

  it('should have correct marketplace method signatures', () => {
    type Sign = Parameters<ShadowClient['signContract']>[0]
    expectTypeOf<Sign>().toEqualTypeOf<{
      listingId: string
      durationHours: number
      agreedToTerms: boolean
      quoteId: string
      idempotencyKey: string
    }>()
    expectTypeOf<Parameters<ShadowClient['createListing']>[0]>().toMatchTypeOf<{
      title: string
      messageFee: number
      baseDailyRate: number
    }>()
    expectTypeOf<Parameters<ShadowClient['terminateContract']>[1]>().toMatchTypeOf<{
      idempotencyKey: string
    }>()
    expectTypeOf<Awaited<ReturnType<ShadowClient['listContracts']>>>().toMatchTypeOf<{
      items: unknown[]
      nextOffset?: number | null
    }>()
    expectTypeOf<Awaited<ReturnType<ShadowClient['getContract']>>>().toMatchTypeOf<{
      contract: { id: string }
      reports: unknown[]
    }>()
  })

  it('should have correct media method signatures', () => {
    expectTypeOf<ShadowClient['uploadMedia']>().toEqualTypeOf<
      (file: Blob, filename: string, scope?: string) => Promise<unknown>
    >()
    expectTypeOf<ShadowClient['downloadFile']>().toEqualTypeOf<
      (contentRef: string) => Promise<Response>
    >()
  })
})
