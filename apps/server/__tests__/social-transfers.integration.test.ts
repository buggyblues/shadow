import { randomUUID } from 'node:crypto'
import { and, eq, inArray } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '../src/db'
import {
  users,
  communityAssetTransferLogs,
  communityAssetGrants,
  commerceIdempotencyKeys,
} from '../src/db/schema'
import { businessFixture } from './fixtures/business'

describe.runIf(process.env.DATABASE_URL)('First-party assets, tips and gifts', () => {
  const { container, account } = businessFixture()
  type User = Awaited<ReturnType<typeof account>>
  let merchant: User, sender: User, recipient: User, peer: User, shop: string
  const request = async (result: Promise<Response>, expected = 200) => {
    const res = await result
    const body = await res.json()
    expect(res.status, JSON.stringify(body).slice(0, 160)).toBe(expected)
    return body
  }
  const balance = async (person = sender) =>
    Number((await request(person.request('/wallet'))).balance)
  const service = container.resolve('communityAssetService')
  const actor = {
    kind: 'system' as const,
    service: 'asset-expiry',
    capabilities: ['economy:assets:write'],
  }
  const inventory = '/economy/assets'
  const asset = (id: string) => inventory + '/' + id
  const catalog = () => '/shops/' + shop + '/assets'
  const make = async () => {
    const input = {
      assetType: 'coupon',
      name: 'Session credit',
      giftable: true,
      consumable: true,
      status: 'active',
      expiresAfterDays: 14,
      idempotencyKey: randomUUID(),
    }
    return request(merchant.request(catalog(), 'POST', input), 201)
  }
  const grant = async (definitionId: string, owner = sender) =>
    service.grantToUser({
      actor,
      ownerUserId: owner.id,
      definitionId,
      quantity: 2,
      sourceKind: 'test',
      sourceId: randomUUID(),
      idempotencyKey: randomUUID(),
    })
  beforeAll(async () => {
    ;[merchant, sender, recipient, peer] = await Promise.all([
      account(),
      account(),
      account(),
      account(),
    ])
    shop = (await request(merchant.request('/me/shop'))).id
    for (const person of [sender, peer])
      await container
        .resolve('ledgerService')
        .credit({ userId: person.id, type: 'topup', amount: 5000 })
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })
  afterAll(async () => {
    if (!merchant) return
    for (const user of [sender, recipient, peer, merchant])
      await db.delete(users).where(eq(users.id, user.id))
  })

  it('serializes competing daily limits and concurrent retry keys, then pays the exact net once', async () => {
    vi.stubEnv('SHADOWOB_TIP_DAILY_COUNT_LIMIT', '2')
    vi.stubEnv('SHADOWOB_TIP_DAILY_AMOUNT_LIMIT', '150')
    vi.stubEnv('SHADOWOB_COMMERCE_PLATFORM_FEE_BPS', '1000')
    vi.stubEnv('SHADOWOB_COMMERCE_SETTLEMENT_DELAY_DAYS', '0')
    const message = 'Keep making music'
    const input = {
      recipientUserId: recipient.id,
      amount: 100,
      message,
      idempotencyKey: randomUUID(),
    }
    const send = (body = input) => sender.request('/economy/tips', 'POST', body)
    const before = await balance()
    const [a, b] = await Promise.all([request(send(), 201), request(send(), 201)])
    expect(a.tip).toMatchObject({ id: b.tip.id, sellerNet: 90, platformFee: 10 })
    await request(send({ ...input, amount: 20 }), 409)
    await request(send({ ...input, recipientUserId: peer.id }), 409)
    const pair = await Promise.all(
      [1, 2].map(() => send({ ...input, amount: 40, idempotencyKey: randomUUID() })),
    )
    expect(pair.map((row) => row.status).sort()).toEqual([201, 429])
    expect(await balance()).toBe(before - 140)
    const [proof] = await db
      .select()
      .from(commerceIdempotencyKeys)
      .where(eq(commerceIdempotencyKeys.key, input.idempotencyKey))
    expect(JSON.stringify(proof?.response)).not.toContain(message)
    const history = await request(recipient.request('/economy/tips?limit=1'))
    expect(history.nextOffset).toBe(1)
    expect(history.tips[0]).not.toHaveProperty('idempotencyKey')
    expect((await request(sender.request('/economy/tips?direction=sent'))).tips).toHaveLength(2)
    const start = await balance(recipient)
    await Promise.all(
      [1, 2].map(() => request(recipient.request('/economy/settlements/settle', 'POST', {}))),
    )
    expect(await balance(recipient)).toBe(start + 126)
  })

  it('binds the catalog to a merchant and keeps asset policy stable after issuance', async () => {
    const input = {
      name: 'Gift card',
      assetType: 'coupon',
      status: 'active',
      giftable: true,
      idempotencyKey: randomUUID(),
    }
    const save = () => request(merchant.request(catalog(), 'POST', input), 201)
    const [first, second] = await Promise.all([save(), save()])
    expect(first.id).toBe(second.id)
    await request(peer.request(catalog(), 'POST', input), 403)
    await request(sender.request(catalog()), 403)
    const edit = (changes: object, status = 200) =>
      request(
        merchant.request(catalog() + '/' + first.id, 'PATCH', {
          ...changes,
          idempotencyKey: randomUUID(),
        }),
        status,
      )
    expect((await edit({ name: 'Member pass' })).name).toBe('Member pass')
    await grant(first.id)
    await edit({ giftable: false }, 409)
    expect((await request(merchant.request(catalog()))).assets[0].giftable).toBe(true)
  })

  it('scopes a retry to its actor and resource, with atomic lock, unlock and consumption', async () => {
    const definition = await make()
    const [one, two, three] = await Promise.all([
      grant(definition.id),
      grant(definition.id),
      grant(definition.id, peer),
    ])
    const key = randomUUID()
    const run = (person: User, id: string, op: string, idempotencyKey = key, status = 200) =>
      request(person.request(asset(id) + '/' + op, 'POST', { idempotencyKey }), status)
    const pair = await Promise.all([run(sender, one.id, 'lock'), run(sender, one.id, 'lock')])
    expect(pair[0].grant.id).toBe(pair[1].grant.id)
    await run(sender, two.id, 'lock', key, 409)
    await run(sender, one.id, 'unlock', key, 409)
    await run(peer, one.id, 'lock', key, 403)
    expect((await run(peer, three.id, 'lock')).grant.id).toBe(three.id)
    await run(sender, one.id, 'consume', randomUUID(), 400)
    await run(sender, one.id, 'unlock', randomUUID())
    const stop = randomUUID()
    const [a, b] = await Promise.all([
      run(sender, one.id, 'consume', stop),
      run(sender, one.id, 'consume', stop),
    ])
    expect(a.grant.id).toBe(b.grant.id)
    expect(a.grant.status).toBe('consumed')
    expect(a.grant.remainingQuantity).toBe(0)
    await run(sender, two.id, 'revoke', randomUUID())
    expect((await request(sender.request(asset(two.id)))).grant.status).toBe('revoked')
    await request(peer.request(asset(two.id)), 403)
    expect((await request(sender.request(inventory + '?limit=1'))).nextOffset).toBe(1)
  })

  it('rolls back the whole gift on a bad asset and keeps separate senders using the same key independent', async () => {
    const definition = await make()
    const [own, other] = await Promise.all([grant(definition.id), grant(definition.id, peer)])
    const before = await balance()
    const key = randomUUID()
    const send = (from: User, ids: string[], status = 201, amount = 40) =>
      request(
        from.request('/economy/gifts', 'POST', {
          recipientUserId: recipient.id,
          assets: ids.map((assetGrantId) => ({ assetGrantId })),
          currencies: [{ currencyCode: 'shrimp_coin', amount }],
          message: 'Gift',
          idempotencyKey: key,
        }),
        status,
      )
    await send(sender, [own.id, own.id], 400)
    await send(sender, [own.id, other.id], 403)
    expect(await balance()).toBe(before)
    expect((await service.getGrant(own.id))?.grant.remainingQuantity).toBe(2)
    const [a, b] = await Promise.all([send(sender, [own.id]), send(sender, [own.id])])
    expect(a.gift.id).toBe(b.gift.id)
    await send(sender, [own.id], 409, 41)
    await send(peer, [other.id])
    expect(await balance()).toBe(before - 40)
    expect((await service.getGrant(own.id))?.grant.remainingQuantity).toBe(1)
    const list = await request(recipient.request('/economy/gifts'))
    expect(list.gifts).toHaveLength(2)
    const grants = new Set()
    for (const gift of list.gifts) {
      expect(gift.items).toHaveLength(2)
      expect(gift).not.toHaveProperty('idempotencyKey')
      const item = gift.items.find((line: { itemKind: string }) => line.itemKind === 'asset')
      const received = await request(recipient.request(asset(item.assetGrantId)))
      grants.add(received.grant.id)
      expect(received.grant.ownerUserId).toBe(recipient.id)
      expect(received.grant.metadata).toEqual({})
    }
    expect(grants.size).toBe(2)
    expect((await request(sender.request('/economy/gifts?direction=sent'))).gifts).toHaveLength(1)
  })

  it('honors blocks and restricted recipients for gifts and tips before accepting payment', async () => {
    const starting = await balance(peer)
    const denied = async () => {
      const base = { recipientUserId: recipient.id, idempotencyKey: randomUUID() }
      await request(peer.request('/economy/tips', 'POST', { ...base, amount: 15 }), 403)
      await request(
        peer.request('/economy/gifts', 'POST', {
          ...base,
          currencies: [{ currencyCode: 'shrimp_coin', amount: 15 }],
        }),
        403,
      )
    }
    await db
      .update(users)
      .set({ economyStatus: 'economy_restricted' })
      .where(eq(users.id, recipient.id))
    try {
      await denied()
    } finally {
      await db.update(users).set({ economyStatus: 'normal' }).where(eq(users.id, recipient.id))
    }
    await db.update(users).set({ suspendedAt: new Date() }).where(eq(users.id, recipient.id))
    try {
      await denied()
    } finally {
      await db.update(users).set({ suspendedAt: null }).where(eq(users.id, recipient.id))
    }
    await request(recipient.request('/friends/blocked/' + peer.id, 'PUT', {}))
    try {
      await denied()
    } finally {
      await request(recipient.request('/friends/blocked/' + peer.id, 'DELETE'))
    }
    expect(await balance(peer)).toBe(starting)
  })

  it('uses the current Bot creator selected by the payer and never strands money on a Bot', async () => {
    const space = await request(
      merchant.request('/servers', 'POST', { name: 'Artists ' + randomUUID() }),
      201,
    )
    const base = '/servers/' + space.id
    const agent = await request(
      merchant.request('/bots', 'POST', {
        name: 'Artist',
        username: 'artist_' + randomUUID().slice(0, 9),
        allowedServerIds: [space.id],
      }),
      201,
    )
    try {
      await request(merchant.request(base + '/bots', 'POST', { botIds: [agent.id] }))
      const before = await balance(peer)
      const tip = {
        amount: 40,
        context: { kind: 'bot', id: agent.id },
        idempotencyKey: randomUUID(),
      }
      const send = (recipientUserId: string) =>
        peer.request('/economy/tips', 'POST', { ...tip, recipientUserId })
      await request(send(merchant.id), 409)
      await request(peer.request(base + '/join', 'POST', { inviteCode: space.inviteCode }))
      const list = await request(peer.request(base + '/members'))
      const row = list.find((item: { userId: string }) => item.userId === agent.userId)
      expect(row.bot.id).toBe(agent.id)
      expect(row.creator.uid).toBe(merchant.id)
      await request(send(recipient.id), 409)
      await request(send(agent.userId), 409)
      await request(
        peer.request('/economy/gifts', 'POST', {
          recipientUserId: agent.userId,
          idempotencyKey: randomUUID(),
          currencies: [{ currencyCode: 'shrimp_coin', amount: 20 }],
        }),
        409,
      )
      expect(await balance(peer)).toBe(before)
      const saved = await request(send(row.creator.uid), 201)
      expect(saved.tip).toMatchObject({
        recipientUserId: merchant.id,
        contextKind: 'bot',
        contextId: agent.id,
      })
      expect(
        (await request(merchant.request('/economy/tips'))).tips.map((v: { id: string }) => v.id),
      ).toContain(saved.tip.id)
      await request(peer.request(base + '/leave', 'POST'))
      expect((await request(send(merchant.id), 201)).tip.id).toBe(saved.tip.id)
      tip.idempotencyKey = randomUUID()
      await request(send(merchant.id), 409)
      expect(await balance(peer)).toBe(before - 40)
    } finally {
      await db.delete(users).where(eq(users.id, agent.userId))
    }
  })

  it('immediately denies expired grants, then sweeps active and locked grants once with two schedulers', async () => {
    const definition = await make()
    const owned = await Promise.all([grant(definition.id), grant(definition.id)])
    const [one, two] = owned
    const ids = owned.map((item) => item.id)
    await request(
      sender.request(asset(one!.id) + '/lock', 'POST', { idempotencyKey: randomUUID() }),
    )
    await db
      .update(communityAssetGrants)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(inArray(communityAssetGrants.id, ids))
    expect((await request(sender.request(asset(one!.id)))).grant.status).toBe('expired')
    await request(
      sender.request(asset(one!.id) + '/unlock', 'POST', { idempotencyKey: randomUUID() }),
      409,
    )
    await request(
      sender.request(asset(two!.id) + '/consume', 'POST', { idempotencyKey: randomUUID() }),
      409,
    )
    await request(
      sender.request('/economy/gifts', 'POST', {
        recipientUserId: recipient.id,
        assets: [{ assetGrantId: two!.id }],
        idempotencyKey: randomUUID(),
      }),
      409,
    )
    await Promise.all([service.expireDueGrants({ actor }), service.expireDueGrants({ actor })])
    const logs = await db
      .select()
      .from(communityAssetTransferLogs)
      .where(
        and(
          inArray(communityAssetTransferLogs.grantId, ids),
          eq(communityAssetTransferLogs.action, 'expire'),
        ),
      )
    expect(logs).toHaveLength(2)
    for (const id of ids)
      expect((await service.getGrant(id))?.grant).toMatchObject({
        remainingQuantity: 0,
        status: 'expired',
      })
  })
})
