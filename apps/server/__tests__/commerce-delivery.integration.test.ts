import { randomUUID } from 'node:crypto'
import { eq, inArray } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '../src/db'
import {
  channelMembers,
  channels,
  commerceDeliverables,
  commerceFulfillmentJobs,
  commerceFulfillmentRecords,
  commerceOffers,
  communityAssetDefinitions,
  communityAssetGrants,
  economyAuditEvents,
  entitlements,
  messages,
  settlementLines,
  users,
} from '../src/db/schema'
import { businessFixture } from './fixtures/business'

describe.runIf(process.env.DATABASE_URL)('Account fulfillment, recovery and cancellation', () => {
  const { account, container } = businessFixture()
  type Person = Awaited<ReturnType<typeof account>>
  let buyer: Person, seller: Person, peer: Person, bot: { id: string }, operator: Person
  let shop: string, channel: string
  const request = async (input: Promise<Response>, status = 200) => {
    const response = await input
    const data = await response.json()
    expect(response.status, JSON.stringify(data).slice(0, 200)).toBe(status)
    return data
  }
  const root = () => '/shops/' + shop
  const balance = async (person = buyer) =>
    Number((await request(person.request('/wallet'))).balance)
  const catalog = async () => {
    const { id, defaultOfferId: offer } = await request(
      seller.request(root() + '/products', 'POST', {
        name: 'Team asset license',
        type: 'entitlement',
        slug: randomUUID(),
        basePrice: 100,
        status: 'active',
        entitlementConfig: {
          resourceType: 'template',
          resourceId: randomUUID(),
          capability: 'use',
        },
        idempotencyKey: randomUUID(),
      }),
      201,
    )
    const path = root() + '/offers/' + offer + '/deliverables'
    const add = (data: Record<string, unknown>, status = 201, person = seller) =>
      request(person.request(path, 'POST', { idempotencyKey: randomUUID(), ...data }), status)
    const buy = (data: Record<string, unknown> = {}, status = 201) =>
      request(
        buyer.request('/commerce/offers/' + offer + '/purchase', 'POST', {
          expectedAmount: 100,
          idempotencyKey: randomUUID(),
          ...data,
        }),
        status,
      )
    const message = {
      kind: 'message',
      resourceId: 'welcome',
      resourceType: 'text',
      senderBotUserId: bot.id,
      metadata: { message: 'Order received' },
    }
    return { id, offer, path, add, buy, message }
  }
  const delivery = (id: string, person = buyer, status = 200) =>
    request(person.request('/orders/' + id + '/deliveries'), status)
  const refund = (id: string, status = 200) =>
    request(
      seller.request(root() + '/orders/' + id + '/status', 'PUT', { status: 'refunded' }),
      status,
    )
  const destination = () => ({ destinationKind: 'channel', destinationId: channel })
  const records = (id: string) =>
    db.select().from(commerceFulfillmentRecords).where(eq(commerceFulfillmentRecords.orderId, id))
  const sent = () => db.select().from(messages).where(eq(messages.channelId, channel))
  const ops = '/admin/commerce/deliveries'
  const worker = container.resolve('commerceFulfillmentService')

  beforeAll(async () => {
    vi.stubEnv('SHADOWOB_COMMERCE_SETTLEMENT_DELAY_DAYS', '0')
    vi.stubEnv('SHADOWOB_COMMERCE_PLATFORM_FEE_BPS', '0')
    ;[buyer, seller, peer, operator] = await Promise.all([
      account(),
      account(),
      account(),
      account(),
    ])
    await db.update(users).set({ isAdmin: true }).where(eq(users.id, operator.id))
    shop = (await request(seller.request('/me/shop'))).id
    const space = await request(
      seller.request('/servers', 'POST', { name: 'Seller ' + randomUUID() }),
      201,
    )
    const team = '/servers/' + space.id
    await request(buyer.request(team + '/join', 'POST', { inviteCode: space.inviteCode }))
    channel = (
      await request(seller.request(team + '/channels', 'POST', { name: 'Purchases' }), 201)
    ).id
    const agent = await request(
      seller.request('/bots', 'POST', {
        name: 'Fulfillment',
        username: 'ship_' + randomUUID().slice(0, 10),
        allowedServerIds: [space.id],
      }),
      201,
    )
    bot = agent.botUser
    expect(
      (await request(seller.request(team + '/bots', 'POST', { botIds: [agent.id] }))).added,
    ).toEqual([agent.id])
    await request(seller.request('/channels/' + channel + '/members', 'POST', { userId: bot.id }))
    await container
      .resolve('ledgerService')
      .credit({ userId: buyer.id, type: 'topup', amount: 5000 })
  })
  afterEach(() => vi.restoreAllMocks())
  afterAll(async () => {
    vi.unstubAllEnvs()
    if (operator) {
      await db.delete(users).where(eq(users.id, buyer.id))
      await db.delete(users).where(inArray(users.id, [seller.id, peer.id, bot.id, operator.id]))
    }
  })

  it('binds delivery definitions to seller resources, keys and Bot ownership before any debit', async () => {
    const { add, message, path, buy } = await catalog()
    const start = await balance()
    await add(message, 403, peer)
    await add({ ...message, senderBotUserId: peer.id }, 403)
    await add({ ...message, kind: 'currency', metadata: {} }, 403)
    await add({ ...message, kind: 'paid_file', resourceId: randomUUID() }, 403)
    await add({ ...message, kind: 'community_asset', resourceId: randomUUID() }, 403)
    await add({ ...message, idempotencyKey: undefined }, 400)
    const key = randomUUID()
    const [a, b] = await Promise.all([
      add({ ...message, idempotencyKey: key }),
      add({ ...message, idempotencyKey: key }),
    ])
    expect(a.id).toBe(b.id)
    await add({ ...message, resourceId: 'another', idempotencyKey: key }, 409)
    await request(peer.request(path), 403)
    expect((await request(seller.request(path))).items).toHaveLength(1)
    await buy({}, 400)
    await buy({ destinationKind: 'channel' }, 400)
    await buy({ destinationKind: 'channel', destinationId: randomUUID() }, 403)
    await db.update(channels).set({ isArchived: true }).where(eq(channels.id, channel))
    try {
      await buy(destination(), 403)
    } finally {
      await db.update(channels).set({ isArchived: false }).where(eq(channels.id, channel))
    }
    expect(await balance()).toBe(start)
    expect((await request(seller.request(path + '/' + a.id, 'DELETE'))).status).toBe('archived')
    expect((await request(seller.request(path))).items).toEqual([])
  })

  it('rolls a partial send back, requeues once with an audited operator and commits a single message with its receipt', async () => {
    const { add, buy, message } = await catalog()
    await add(message)
    const prior = await sent()
    const service = container.resolve('messageService')
    const record = service.recordDelivery.bind(service)
    vi.spyOn(service, 'recordDelivery').mockImplementationOnce(async (...args) => {
      await record(...args)
      throw new Error('mock error with private details')
    })
    const { order } = await buy(destination())
    const [job] = (await delivery(order.id)).items
    expect(job).toMatchObject({
      status: 'failed',
      attempts: 1,
      lastErrorCode: 'COMMERCE_FULFILLMENT_FAILED',
      managed: true,
    })
    expect(job.nextRunAt).toBeTruthy()
    expect(await sent()).toHaveLength(prior.length)
    expect(await records(order.id)).toHaveLength(0)
    await delivery(order.id, peer, 403)
    expect((await delivery(order.id, seller)).items[0].id).toBe(job.id)
    const review = ops + '?status=failed&orderId=' + order.id
    await request(buyer.request(review), 403)
    expect((await request(operator.request(review))).items[0].id).toBe(job.id)
    const key = randomUUID()
    const retry = (status = 200, idempotencyKey = key, actor = operator) =>
      request(
        actor.request(ops + '/' + job.id + '/retry', 'POST', {
          reason: 'fault handled',
          idempotencyKey,
        }),
        status,
      )
    await retry(403, key, peer)
    await Promise.all([retry(), retry()])
    await retry(409, randomUUID())
    const results = await Promise.all([worker.processJob(job.id), worker.processJob(job.id)])
    expect(results[0]?.status).toBe('sent')
    expect(results[0]?.resultMessageId).toBe(results[1]?.resultMessageId)
    const [item] = (await delivery(order.id)).items
    expect(item).toMatchObject({
      status: 'sent',
      attempts: 1,
      lastErrorCode: null,
      resultType: 'message',
      resultId: results[0]?.resultMessageId,
    })
    expect((await retry()).status).toBe('sent')
    expect(await sent()).toHaveLength(prior.length + 1)
    expect(await records(order.id)).toHaveLength(1)
    expect(
      await db.select().from(economyAuditEvents).where(eq(economyAuditEvents.idempotencyKey, key)),
    ).toHaveLength(1)
    expect(
      (await db.select().from(channelMembers).where(eq(channelMembers.channelId, channel)))
        .map((m) => m.userId)
        .sort(),
    ).toEqual([seller.id, bot.id].sort())
  })

  it('disallows legacy payout replay and cancels a scheduled send when the buyer has been refunded', async () => {
    const { add, buy, message } = await catalog()
    await add(message)
    const before = await sent()
    vi.spyOn(container.resolve('messageService'), 'recordDelivery').mockRejectedValueOnce(
      new Error('transient'),
    )
    const { order } = await buy(destination())
    const [job] = (await delivery(order.id)).items
    await db
      .update(commerceFulfillmentJobs)
      .set({ metadata: {}, nextRunAt: null })
      .where(eq(commerceFulfillmentJobs.id, job.id))
    const retry = () =>
      operator.request(ops + '/' + job.id + '/retry', 'POST', {
        reason: 'confirmed',
        idempotencyKey: randomUUID(),
      })
    await request(retry(), 409)
    expect((await worker.processJob(job.id))?.status).toBe('failed')
    await db
      .update(commerceFulfillmentJobs)
      .set({ metadata: { deliveryVersion: 1 } })
      .where(eq(commerceFulfillmentJobs.id, job.id))
    await refund(order.id)
    expect((await worker.processJob(job.id))?.status).toBe('cancelled')
    await request(retry(), 409)
    expect(await records(order.id)).toHaveLength(0)
    expect(await sent()).toHaveLength(before.length)
  })

  it('fulfills the default offer for a cart and keeps pending deliveries available until refund or completion', async () => {
    const { id, path, add } = await catalog()
    const [asset] = await db
      .insert(communityAssetDefinitions)
      .values({
        name: 'Cart badge',
        shopId: shop,
        issuerKind: 'shop',
        issuerId: shop,
        assetType: 'badge',
        status: 'active',
      })
      .returning()
    const item = await add({
      kind: 'community_asset',
      resourceType: 'badge',
      resourceId: asset!.id,
    })
    const original = await balance()
    const order = await request(
      buyer.request(root() + '/orders', 'POST', {
        items: [{ productId: id, quantity: 1 }],
        expectedAmount: 100,
        idempotencyKey: randomUUID(),
      }),
      201,
    )
    const [job] = (await delivery(order.id)).items
    expect(job.status).toBe('pending')
    await request(seller.request(path + '/' + item.id, 'DELETE'), 409)
    await worker.processJob(job.id)
    const [sent] = (await delivery(order.id)).items
    expect(sent).toMatchObject({ status: 'sent', resultType: 'community_asset_grant' })
    await request(seller.request(path + '/' + item.id, 'DELETE'))
    await refund(order.id)
    expect(await balance()).toBe(original)
    expect(
      (await container.resolve('communityAssetService').getGrant(sent.resultId))?.grant.status,
    ).toBe('revoked')
  })

  it('requires the original settlement before refunding a buyer', async () => {
    const { buy } = await catalog()
    const before = await balance()
    const { order } = await buy()
    const missing = randomUUID()
    const [line] = await db
      .update(settlementLines)
      .set({ sourceId: missing })
      .where(eq(settlementLines.sourceId, order.id))
      .returning()
    expect(line).toBeDefined()
    try {
      await refund(order.id, 409)
      expect(await balance()).toBe(before - 100)
    } finally {
      await db
        .update(settlementLines)
        .set({ sourceId: order.id })
        .where(eq(settlementLines.id, line!.id))
    }
    await refund(order.id)
    expect(await balance()).toBe(before)
  })

  it('reverses only recorded platform rewards and reports the live order on retry', async () => {
    const { id, offer, buy } = await catalog()
    const before = await balance()
    const issued = await balance(seller)
    await db.insert(commerceDeliverables).values({
      productId: id,
      offerId: offer,
      kind: 'currency',
      resourceType: 'coins',
      resourceId: 'bonus',
      metadata: { amount: 25 },
    })
    await buy({}, 403)
    expect(await balance()).toBe(before)
    await db
      .update(commerceOffers)
      .set({ originKind: 'platform' })
      .where(eq(commerceOffers.id, offer))
    const body = { idempotencyKey: randomUUID() }
    const result = await buy(body)
    expect(result.fulfillmentJobs[0].status).toBe('sent')
    expect(await balance()).toBe(before - 100 + 25)
    expect((await delivery(result.order.id)).items[0].resultType).toBe('currency')
    await Promise.all([refund(result.order.id), refund(result.order.id)])
    expect(await balance()).toBe(before)
    expect(await balance(seller)).toBe(issued)
    expect((await buy(body)).order.status).toBe('refunded')
    expect((await buy(body)).entitlement.isActive).toBe(false)
    expect(await records(result.order.id)).toHaveLength(1)
  })

  it.each([
    false,
    true,
  ])('revokes unused assets, leaves transferred assets and the order intact (transferred %s)', async (transfer) => {
    const { add, buy } = await catalog()
    const [asset] = await db
      .insert(communityAssetDefinitions)
      .values({
        name: 'Entry badge',
        shopId: shop,
        issuerKind: 'shop',
        issuerId: shop,
        assetType: 'badge',
        status: 'active',
        giftable: true,
      })
      .returning()
    const before = await balance()
    await add({ kind: 'community_asset', resourceType: 'badge', resourceId: asset!.id })
    const { order, entitlement } = await buy()
    const [receipt] = await records(order.id)
    expect(receipt?.resultType).toBe('community_asset_grant')
    const service = container.resolve('communityAssetService')
    const grantId = receipt!.resultId!
    if (transfer)
      await db.transaction((tx) =>
        service.transferGrant(
          {
            grantId,
            actorUserId: buyer.id,
            recipientUserId: peer.id,
            referenceType: 'gift',
            referenceId: randomUUID(),
            idempotencyKey: randomUUID(),
          },
          tx,
        ),
      )
    const result = await refund(order.id, transfer ? 409 : 200)
    if (transfer) expect(result.code).toBe('DELIVERY_ASSET_REVIEW_REQUIRED')
    const [grant] = await db
      .select()
      .from(communityAssetGrants)
      .where(eq(communityAssetGrants.id, grantId))
    const [right] = await db.select().from(entitlements).where(eq(entitlements.id, entitlement.id))
    expect(grant?.status).toBe(transfer ? 'consumed' : 'revoked')
    expect(right?.isActive).toBe(transfer)
    expect(await balance()).toBe(before - (transfer ? 100 : 0))
  })
})
