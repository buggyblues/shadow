import { randomUUID } from 'node:crypto'
import { eq, inArray } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '../src/db'
import { channels, members, servers, users } from '../src/db/schema'
import { businessFixture } from './fixtures/business'

describe.runIf(process.env.DATABASE_URL)('Community services through the account API', () => {
  const { account, container } = businessFixture()
  type Member = Awaited<ReturnType<typeof account>>
  let owner: Member, buyer: Member, stranger: Member
  const serverId = randomUUID(),
    slug = 'community-' + randomUUID()
  const channelId = randomUUID(),
    voiceId = randomUUID(),
    privateId = randomUUID()
  const team = '/servers/' + slug
  const room = '/channels/' + channelId
  const voice = '/channels/' + voiceId + '/voice'
  const store = team + '/shop'
  async function json(request: Promise<Response>, status = 200) {
    const response = await request
    const result = await response.json()
    expect(response.status, result.code ?? result.error ?? 'Unexpected HTTP response').toBe(status)
    return result
  }
  beforeAll(async () => {
    vi.stubEnv('SHADOWOB_DISABLE_RATE_LIMITS', '1')
    ;[owner, buyer, stranger] = await Promise.all([account(), account(), account()])
    await db.insert(servers).values({
      id: serverId,
      slug,
      name: 'Community',
      ownerId: owner.id,
      inviteCode: randomUUID().slice(0, 8),
    })
    await db.insert(members).values([
      { serverId, userId: owner.id, role: 'owner' },
      { serverId, userId: buyer.id },
    ])
    await db.insert(channels).values([
      { id: channelId, serverId, name: 'Messages' },
      { id: privateId, serverId, name: 'Private', isPrivate: true },
      { id: voiceId, serverId, name: 'Voice', type: 'voice' },
    ])
    await container
      .resolve('ledgerService')
      .credit({ userId: buyer.id, type: 'topup', amount: 1200 })
  })
  afterAll(async () => {
    vi.unstubAllEnvs()
    if (stranger) {
      await db.delete(servers).where(eq(servers.id, serverId))
      await db.delete(users).where(inArray(users.id, [buyer.id, owner.id, stranger.id]))
    }
  })

  it('rejects a friend request only as its recipient', async () => {
    const { id } = await json(buyer.request('/friends/request', 'POST', { userId: owner.id }), 201)
    const path = '/friends/' + id + '/reject'
    await json(stranger.request(path, 'POST', {}), 403)
    await json(owner.request(path, 'POST', {}))
    expect(await json(buyer.request('/friends/sent'))).toEqual([])
    expect(await json(owner.request('/friends'))).toEqual([])
  })

  it('limits visibility by membership and keeps concurrent reactions idempotent', async () => {
    const visible = await json(buyer.request(team + '/channels'))
    const ids = visible.map((row: { id: string }) => row.id)
    expect(ids).toContain(channelId)
    expect(ids).not.toContain(privateId)
    await json(stranger.request(team + '/channels'), 403)
    const { id } = await json(
      owner.request(room + '/messages', 'POST', { content: 'Feedback' }),
      201,
    )
    const path = '/messages/' + id + '/reactions'
    const emoji = '🔥'
    const react = () => json(buyer.request(path, 'POST', { emoji }), 201)
    const [first, replayed] = await Promise.all([react(), react()])
    expect(first.id).toBe(replayed.id)
    expect(await json(owner.request(path))).toEqual([{ emoji, count: 1, userIds: [buyer.id] }])
    await json(stranger.request(path), 403)
    await json(buyer.request(path + '/' + encodeURIComponent(emoji), 'DELETE'))
    expect(await json(owner.request(path))).toEqual([])
  })

  it('keeps a single active thread and enforces scope, pagination and archive state on every write', async () => {
    const { id: parentMessageId } = await json(
      owner.request(room + '/messages', 'POST', { content: 'Parent' }),
      201,
    )
    const open = () =>
      json(owner.request(room + '/threads', 'POST', { name: 'Launch', parentMessageId }), 201)
    const [first, second] = await Promise.all([open(), open()])
    expect(first.id).toBe(second.id)
    const path = '/threads/' + first.id
    expect(await json(buyer.request(room + '/threads'))).toHaveLength(1)
    expect(await json(buyer.request(path))).toMatchObject({ creatorId: owner.id, parentMessageId })
    await json(stranger.request(path), 403)
    await json(buyer.request(path, 'PATCH', { isArchived: true }), 403)
    const hidden = await json(
      owner.request('/channels/' + privateId + '/messages', 'POST', { content: 'Protected' }),
      201,
    )
    const foreign = { content: 'Invalid reference', replyToId: hidden.id }
    await json(buyer.request(path + '/messages', 'POST', foreign), 404)
    await json(buyer.request(room + '/messages', 'POST', foreign), 404)
    const earlier = await json(buyer.request(path + '/messages', 'POST', { content: 'First' }), 201)
    const later = await json(
      owner.request(path + '/messages', 'POST', { content: 'Second', replyToId: earlier.id }),
      201,
    )
    const page = await json(buyer.request(path + '/messages?limit=1'))
    expect(page[0].id).toBe(later.id)
    expect(page[0].cursor).toBeTruthy()
    const previous = await json(
      buyer.request(path + '/messages?limit=1&cursor=' + encodeURIComponent(page[0].cursor)),
    )
    expect(previous[0].id).toBe(earlier.id)
    await json(owner.request(path, 'PATCH', { isArchived: true }))
    await json(buyer.request(path + '/messages', 'POST', { content: 'Too late' }), 400)
    const next = await open()
    expect(next.id).not.toBe(first.id)
    await json(
      buyer.request('/threads/' + next.id + '/messages', 'POST', {
        content: 'Other thread',
        replyToId: earlier.id,
      }),
      404,
    )
    await json(owner.request(path, 'PATCH', { isArchived: false }), 409)
    expect(await json(owner.request(room + '/threads'))).toHaveLength(1)
  })

  it('issues and renews credentials only for the connected participant and the intended device', async () => {
    const client = { clientId: 'desktop' }
    vi.stubEnv('AGORA_APP_ID', '')
    await json(buyer.request(voice + '/join', 'POST', client), 503)
    vi.stubEnv('AGORA_APP_ID', randomUUID().replaceAll('-', ''))
    vi.stubEnv('AGORA_APP_CERTIFICATE', randomUUID().replaceAll('-', ''))
    await json(stranger.request(voice + '/join', 'POST', client), 403)
    await json(buyer.request(voice + '/renew', 'POST', client), 409)
    const joined = await json(buyer.request(voice + '/join', 'POST', client))
    expect(joined.credentials.token).toBeTruthy()
    expect(joined.state.participantCount).toBe(1)
    const muted = await json(buyer.request(voice + '/state', 'PATCH', { ...client, muted: true }))
    expect(muted.participant.isMuted).toBe(true)
    expect((await json(owner.request(voice + '/state'))).participants[0].userId).toBe(buyer.id)
    expect(muted.participant.isDeafened).toBe(false)
    const renewed = await json(buyer.request(voice + '/renew', 'POST', client))
    expect(renewed.credentials.uid).toBe(joined.credentials.uid)
    const mobile = await json(buyer.request(voice + '/join', 'POST', { clientId: 'mobile' }))
    expect(mobile.state.participantCount).toBe(1)
    expect(mobile.credentials.uid).not.toBe(joined.credentials.uid)
    await json(buyer.request(voice + '/renew', 'POST', {}), 409)
    expect(
      (await json(buyer.request(voice + '/leave', 'POST', client))).state.participantCount,
    ).toBe(1)
    await json(buyer.request(voice + '/renew', 'POST', client), 409)
    const second = await json(buyer.request(voice + '/renew', 'POST', { clientId: 'mobile' }))
    expect(second.credentials.uid).toBe(mobile.credentials.uid)
    expect((await json(buyer.request(voice + '/leave', 'POST', {}))).state.participantCount).toBe(0)
    await json(buyer.request(voice + '/renew', 'POST', { clientId: 'mobile' }), 409)
  })

  it.runIf(process.env.REDIS_URL)(
    'serializes simultaneous voice joins and partial updates across API nodes',
    async () => {
      vi.stubEnv('AGORA_APP_ID', randomUUID().replaceAll('-', ''))
      vi.stubEnv('AGORA_APP_CERTIFICATE', randomUUID().replaceAll('-', ''))
      const second = businessFixture()
      const connect = (index: number) =>
        json(
          index % 2
            ? second.call(buyer.cookie, voice + '/join', 'POST', { clientId: 'device-' + index })
            : buyer.request(voice + '/join', 'POST', { clientId: 'device-' + index }),
        )
      await Promise.all(Array.from({ length: 14 }, (_, n) => connect(n)))
      const { participants } = await json(owner.request(voice + '/state'))
      expect(participants).toHaveLength(1)
      const client = { clientId: participants[0].clientId }
      const old = { clientId: client.clientId === 'device-0' ? 'device-1' : 'device-0' }
      await Promise.all([
        json(buyer.request(voice + '/state', 'PATCH', { ...client, muted: true })),
        json(second.call(buyer.cookie, voice + '/state', 'PATCH', { ...client, deafened: true })),
        json(second.call(buyer.cookie, voice + '/state', 'PATCH', { ...old, muted: false }), 409),
      ])
      const final = await json(second.call(owner.cookie, voice + '/state'))
      expect(final.participants).toMatchObject([{ ...client, isMuted: true, isDeafened: true }])
      const [_, result] = await Promise.all([
        json(buyer.request(voice + '/leave', 'POST', client)),
        second.call(buyer.cookie, voice + '/state', 'PATCH', { ...client, speaking: true }),
      ])
      expect([200, 409]).toContain(result.status)
      expect((await json(owner.request(voice + '/state'))).participantCount).toBe(0)
    },
  )
  it('quotes a community offer, isolates carts and restores funds and stock after cancellation', async () => {
    const shop = await json(owner.request(store))
    const path = '/shops/' + shop.id
    const item = await json(
      owner.request(path + '/products', 'POST', {
        name: 'Print',
        slug: randomUUID(),
        type: 'physical',
        basePrice: 150,
        status: 'active',
        specNames: ['Size'],
        skus: [{ price: 150, stock: 4, specValues: ['A4'] }],
        idempotencyKey: randomUUID(),
      }),
      201,
    )
    expect((await json(buyer.request(path))).id).toBe(shop.id)
    expect((await json(buyer.request(path + '/products'))).items[0].id).toBe(item.id)
    const offers = await json(owner.request(path + '/offers'))
    expect(offers.offers[0].productId).toBe(item.id)
    await json(buyer.request(path + '/offers'), 403)
    const skuId = item.skus[0].id
    const quote = '/commerce/offers/' + offers.offers[0].id + '/checkout-preview?skuId=' + skuId
    const preview = await json(buyer.request(quote))
    expect(preview.balance.afterPurchase).toBe(1050)
    await json(buyer.request(quote + '&viewerUserId=' + owner.id), 403)
    const cart = store + '/cart',
      line = { productId: item.id, skuId, quantity: 1 }
    const { id } = await json(buyer.request(cart, 'POST', line), 201)
    await json(owner.request(cart + '/' + id, 'PUT', { quantity: 2 }), 404)
    await json(buyer.request(cart + '/' + id, 'PUT', { quantity: 2 }))
    expect(await json(buyer.request(cart))).toMatchObject([{ quantity: 2, unitPrice: 150 }])
    await json(buyer.request(cart + '/' + id, 'DELETE'))
    expect(await json(buyer.request(cart))).toEqual([])
    const purchase = {
      items: [line],
      idempotencyKey: randomUUID(),
      expectedAmount: 150,
      shippingAddress: { name: 'Test recipient', phone: '555-0100', address: 'Test address' },
    }
    const checkout = (data: object) => buyer.request(path + '/orders', 'POST', data)
    await json(checkout({ ...purchase, expectedAmount: undefined }), 400)
    await json(checkout({ ...purchase, expectedAmount: 151 }), 409)
    expect((await json(buyer.request('/wallet'))).balance).toBe(1200)
    expect((await json(owner.request('/products/' + item.id))).skus[0].stock).toBe(4)
    const [order, duplicate] = await Promise.all([
      json(checkout(purchase), 201),
      json(checkout(purchase), 201),
    ])
    expect(duplicate.id).toBe(order.id)
    await json(checkout({ ...purchase, expectedAmount: 149 }), 409)
    expect(order.status).toBe('paid')
    expect((await json(buyer.request('/wallet'))).balance).toBe(1050)
    const cancel = '/orders/' + order.id + '/cancel'
    const cancelled = await json(buyer.request(cancel, 'POST', {}))
    expect(cancelled.status).toBe('cancelled')
    expect(await json(checkout(purchase), 201)).toMatchObject({ id: order.id, status: 'cancelled' })
    expect((await json(buyer.request('/wallet'))).balance).toBe(1200)
    expect((await json(owner.request('/products/' + item.id))).skus[0].stock).toBe(4)
  })
  it('paginates only authorized in-stock offers for an active text channel', async () => {
    const shop = await json(owner.request(store))
    const path = '/shops/' + shop.id + '/products'
    const make = (name: string, stock: number) =>
      json(
        owner.request(path, 'POST', {
          name,
          slug: randomUUID(),
          type: 'entitlement',
          status: 'active',
          basePrice: 55,
          skus: [{ price: 55, stock }],
          entitlementConfig: {
            resourceType: 'template',
            resourceId: randomUUID(),
            capability: 'use',
          },
          idempotencyKey: randomUUID(),
        }),
        201,
      )
    const a = await make('Pick one', 3)
    const b = await make('Pick two', 2)
    await make('Pick empty', 0)
    const picker = (id: string) =>
      '/commerce/product-picker?channelId=' + id + '&keyword=Pick&limit=1'
    const first = await json(buyer.request(picker(channelId)))
    expect(first.nextOffset).toBe(1)
    const second = await json(buyer.request(picker(channelId) + '&offset=1'))
    expect(second.nextOffset).toBeNull()
    const items = [...first.items, ...second.items]
    expect(items.map((x) => x.offerId).sort()).toEqual([a.defaultOfferId, b.defaultOfferId].sort())
    expect(items[0].shopScope).toEqual({ kind: 'server', id: serverId })
    expect(items[0].snapshot.price).toBe(55)
    await json(stranger.request(picker(channelId)), 403)
    await json(buyer.request(picker(privateId)), 403)
    await json(owner.request(picker(voiceId)), 404)
    await json(buyer.request(picker(channelId) + '&target=channel'), 400)
  })
})
