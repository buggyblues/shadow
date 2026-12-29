import { syncDefaultOffer } from '../src/modules/commerce/default-offer'
import { createApp } from '../src/bootstrap/application'
import { accountFixture } from './fixtures/account-site'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '../src/db'
import {
  entitlements,
  workspaceNodes,
  workspaces,
  oauthApps,
  orders,
  products,
  servers,
  shops,
  users,
  walletTransactions,
  settlementLines,
} from '../src/db/schema'
import { businessFixture } from './fixtures/business'

describe.runIf(process.env.DATABASE_URL)('Account commerce via real sessions', () => {
  const { account, container } = businessFixture()
  type Account = Awaited<ReturnType<typeof account>>
  let seller: Account, buyer: Account, operator: Account, other: Account
  let shopId: string, serverId: string, teamStore: string
  const balance = async (user: Account) =>
    Number((await (await user.request('/account')).json()).wallet.balance)
  const product = async (options: Partial<typeof products.$inferInsert> = {}) => {
    const [row] = await db
      .insert(products)
      .values({
        shopId,
        slug: randomUUID(),
        basePrice: 120,
        name: 'Shared resource',
        type: 'entitlement',
        billingMode: 'subscription',
        status: 'active',
        entitlementConfig: [
          {
            resourceType: 'template',
            resourceId: randomUUID(),
            capability: 'use',
            repeatable: false,
            durationSeconds: 2592000,
            renewalPeriodSeconds: 2592000,
          },
        ],
        ...options,
      })
      .returning()
    await db.transaction((tx) => syncDefaultOffer(tx, row!.id))
    return row!
  }
  const purchase = (id: string, key = randomUUID(), autoRenew = true, expectedAmount = 120) =>
    buyer.request('/shops/' + shopId + '/products/' + id + '/purchase', 'POST', {
      idempotencyKey: key,
      autoRenew,
      expectedAmount,
    })
  async function buy(id: string, autoRenew = false) {
    const receipt = await purchase(id, randomUUID(), autoRenew)
    const payload = await receipt.json()
    expect(receipt.status, JSON.stringify(payload).slice(0, 180)).toBe(201)
    return payload
  }
  beforeAll(async () => {
    ;[seller, buyer, operator, other] = await Promise.all([
      account(),
      account(),
      account(),
      account(),
    ])
    await db.update(users).set({ isAdmin: true }).where(eq(users.id, operator.id))
    const shop = await seller.request('/me/shop', 'POST', {
      name: 'Creator shop',
      visibility: 'public',
    })
    expect(shop.status).toBe(200)
    shopId = (await shop.json()).id
    const [team] = await db
      .insert(servers)
      .values({
        name: 'Team',
        ownerId: seller.id,
        inviteCode: randomUUID().slice(0, 8),
        isPublic: true,
      })
      .returning()
    serverId = team!.id
    const [group] = await db
      .insert(shops)
      .values({ serverId, scopeKind: 'server', name: 'Team shop' })
      .returning()
    teamStore = group!.id
    await container
      .resolve('ledgerService')
      .credit({ userId: buyer.id, amount: 5000, type: 'topup' })
  })
  afterAll(async () => {
    if (seller && buyer && operator && other)
      await db.delete(users).where(inArray(users.id, [seller.id, buyer.id, operator.id, other.id]))
  })
  it('resolves a live operator independently of the account cookie', async () => {
    expect(await (await operator.request('/account')).json()).toMatchObject({
      operator: true,
      userId: operator.id,
    })
    expect(await (await buyer.request('/account')).json()).toMatchObject({
      operator: false,
      userId: buyer.id,
      wallet: { balance: 5000 },
    })
    expect((await buyer.request('/users/' + seller.id + '/shop')).status).toBe(200)
  })
  it('honours the visible price, idempotent checkout, ownership and opt-in only', async () => {
    const row = await product()
    const before = await balance(buyer)
    const path = '/shops/' + shopId + '/products/' + row.id + '/purchase'
    expect((await buyer.request(path, 'POST', { idempotencyKey: randomUUID() })).status).toBe(400)
    expect((await buyer.request(path, 'POST', { expectedAmount: 120 })).status).toBe(400)
    expect(await balance(buyer)).toBe(before)
    expect((await purchase(row.id, randomUUID(), false, 100)).status).toBe(409)
    const key = randomUUID()
    const response = await purchase(row.id, key, false)
    const payload = await response.json()
    expect(response.status, JSON.stringify(payload).slice(0, 180)).toBe(201)
    expect(payload.entitlement.nextRenewalAt).toBeNull()
    const { id } = payload.order
    expect((await (await purchase(row.id, key, false)).json()).order.id).toBe(id)
    expect((await purchase(row.id, key, true)).status).toBe(409)
    expect((await purchase(row.id)).status).toBe(409)
    expect(await balance(buyer)).toBe(before - 120)
    expect((await (await buyer.request('/orders')).json()).items).toContainEqual(
      expect.objectContaining({ id }),
    )
    expect(await (await buyer.request('/orders/' + id)).json()).toMatchObject({
      id,
      totalAmount: 120,
      items: [{ productId: row.id, price: 120 }],
    })
    expect([403, 404]).toContain((await other.request('/orders/' + id)).status)
    const query =
      '/access?shopId=' +
      shopId +
      '&resourceType=template&resourceId=' +
      payload.entitlement.resourceId
    expect(await (await buyer.request(query)).json()).toEqual({ allowed: true })
    expect(await (await other.request(query)).json()).toEqual({ allowed: false })
    expect(
      await (await buyer.request('/entitlements/' + payload.entitlement.id + '/verify')).json(),
    ).toMatchObject({ active: true })
    const cancel = '/entitlements/' + payload.entitlement.id + '/cancel'
    const both = await Promise.all([
      buyer.request(cancel, 'POST', {}),
      buyer.request(cancel, 'POST', {}),
    ])
    expect(both.map((r) => r.status)).toEqual([200, 200])
    const replay = await purchase(row.id, key, false)
    expect(replay.status).toBe(201)
    expect(await replay.json()).toMatchObject({
      order: { id, status: 'refunded' },
      entitlement: { status: 'cancelled' },
      primaryAction: 'view_detail',
      provisioning: { code: 'ENTITLEMENT_NOT_ACTIVE' },
    })
    expect(await balance(buyer)).toBe(before)
    expect(await (await buyer.request(query)).json()).toEqual({ allowed: false })
  })
  it('binds an offer card to its visible message, SKU, confirmed amount and one order', async () => {
    const read = async (response: Promise<Response>, status = 200) => {
      const res = await response
      const body = await res.json()
      expect(res.status, JSON.stringify(body).slice(0, 180)).toBe(status)
      return body
    }
    const listing = await read(
      seller.request('/shops/' + shopId + '/products', 'POST', {
        name: 'Card edition',
        slug: randomUUID(),
        type: 'entitlement',
        billingMode: 'fixed_duration',
        status: 'active',
        basePrice: 120,
        skus: [
          { price: 120, stock: 3 },
          { price: 135, stock: 1 },
        ],
        entitlementConfig: {
          resourceType: 'template',
          resourceId: randomUUID(),
          capability: 'use',
          repeatable: false,
          durationSeconds: 2592000,
        },
        idempotencyKey: randomUUID(),
      }),
      201,
    )
    const stock = async () =>
      (await read(seller.request('/products/' + listing.id))).skus.find(
        (sku: { price: number }) => sku.price === 135,
      ).stock
    const invitation = await read(
      seller.request('/friends/request', 'POST', { userId: buyer.id }),
      201,
    )
    await read(buyer.request('/friends/' + invitation.id + '/accept', 'POST', {}))
    const dm = await read(buyer.request('/channels/dm', 'POST', { userId: seller.id }), 201)
    const options =
      '/commerce/product-picker?channelId=' + dm.id + '&keyword=Card%20edition&limit=1'
    const choices = await read(buyer.request(options))
    expect(choices.items).toHaveLength(1)
    expect(choices.items[0]).toMatchObject({
      offerId: listing.defaultOfferId,
      productId: listing.id,
      purchase: { mode: 'select_sku' },
    })
    expect(choices.items[0]).not.toHaveProperty('id')
    expect((await read(buyer.request(options + '&offset=1'))).items).toEqual([])
    expect([403, 404]).toContain((await other.request(options)).status)
    const path = '/channels/' + dm.id + '/messages'
    const selection = {
      kind: 'offer',
      offerId: listing.defaultOfferId,
      skuId: listing.skus.find((sku: { price: number }) => sku.price === 135).id,
    }
    const clientId = randomUUID()
    const send = (card: object) =>
      seller.request(path, 'POST', {
        clientId,
        content: 'Card edition',
        metadata: { cards: [card] },
      })
    await read(send({ ...selection, snapshot: { price: 1 } }), 400)
    await read(send({ ...selection, kind: 'paid_file' }), 400)
    await read(send({ ...selection, skuId: randomUUID() }), 400)
    const message = await read(send(selection), 201)
    const card = message.metadata.cards[0]
    expect(card).toMatchObject({ ...selection, snapshot: { price: 135 } })
    expect((await read(send(selection), 201)).metadata.cards[0].id).toBe(card.id)
    const second = listing.skus.find((sku: { price: number }) => sku.price === 120)
    await read(send({ ...selection, skuId: second.id }), 409)
    const messages = await read(buyer.request(path))
    expect(JSON.stringify(messages)).toContain(card.id)
    const before = await balance(buyer)
    const purchaseCard = '/messages/' + message.id + '/commerce-cards/' + card.id + '/purchase'
    const request = { expectedAmount: 135, idempotencyKey: randomUUID() }
    const submit = (data: object = request, who = buyer) => who.request(purchaseCard, 'POST', data)
    await read(submit(request, other), 404)
    await read(submit({ idempotencyKey: request.idempotencyKey }), 400)
    await read(submit({ ...request, skuId: second.id }), 409)
    await read(submit({ ...request, expectedAmount: 120 }), 409)
    expect(await balance(buyer)).toBe(before)
    expect(await stock()).toBe(1)
    const [result, duplicate] = await Promise.all([read(submit(), 201), read(submit(), 201)])
    expect(duplicate.order.id).toBe(result.order.id)
    expect(result.order.totalAmount).toBe(135)
    expect(await balance(buyer)).toBe(before - 135)
    expect(await stock()).toBe(0)
    expect((await read(buyer.request(options))).items).toHaveLength(1)
    await read(buyer.request('/entitlements/' + result.entitlement.id + '/cancel', 'POST', {}))
    expect((await read(submit(), 201)).entitlement.status).toBe('cancelled')
    expect(await balance(buyer)).toBe(before)
    expect(await stock()).toBe(1)
    await read(buyer.request('/friends/blocked/' + seller.id, 'PUT', {}))
    expect([403, 404]).toContain((await buyer.request(options)).status)
    await read(submit({ ...request, idempotencyKey: randomUUID() }), 404)
    expect(await balance(buyer)).toBe(before)
    expect(await stock()).toBe(1)
  })
  it('keeps permanent purchases until explicit independent review and exposes only progress', async () => {
    const row = await product({
      billingMode: 'one_time',
      entitlementConfig: [
        { resourceType: 'template', resourceId: randomUUID(), capability: 'use' },
      ],
    })
    const before = await balance(buyer)
    const { entitlement } = await buy(row.id)
    const path = '/entitlements/' + entitlement.id
    const cancel = await buyer.request(path + '/cancel', 'POST', {})
    expect(cancel.status).toBe(409)
    expect(await cancel.json()).toMatchObject({ code: 'ORDER_REFUND_REVIEW_REQUIRED' })
    expect(await (await buyer.request(path + '/verify')).json()).toMatchObject({ active: true })
    const claims = path + '/refund-requests'
    const open = (user: Account) =>
      user.request(claims, 'POST', {
        reason: 'Missing features',
        evidence: { issue: 'private receipt' },
      })
    expect((await open(other)).status).toBe(403)
    const [a, b] = await Promise.all([open(buyer), open(buyer)])
    expect([a.status, b.status].sort()).toEqual([201, 409])
    const { id } = await (a.ok ? a : b).json()
    const list = async (user: Account) => await (await user.request(claims)).json()
    const pending = await list(buyer)
    expect(pending.items).toMatchObject([{ id, status: 'submitted' }])
    expect(pending.items[0]).not.toHaveProperty('evidence')
    expect((await list(other)).items).toHaveLength(0)
    expect((await list(seller)).items).toHaveLength(0)
    const decide = (amount: number) =>
      operator.request('/entitlement-review/' + id + '/decision', 'POST', {
        approved: true,
        refundAmount: amount,
        note: 'Internal decision',
      })
    expect((await decide(0)).status).toBe(409)
    expect((await decide(120)).status).toBe(200)
    const closed = await list(buyer)
    expect(closed.items).toMatchObject([{ id, status: 'entitlement_revoked', refundAmount: 120 }])
    expect(JSON.stringify(closed)).not.toContain('Internal decision')
    expect(closed.items[0]).not.toHaveProperty('reviewerId')
    expect(await balance(buyer)).toBe(before)
  })
  it('renews once under concurrent workers at the agreed price and preserves prepaid access after stopping', async () => {
    const row = await product()
    const { entitlement } = await buy(row.id, true)
    expect(entitlement.nextRenewalAt).toBeTruthy()
    const past = new Date(Date.now() - 2000)
    await db.update(products).set({ basePrice: 700 }).where(eq(products.id, row.id))
    const [due] = await db
      .update(entitlements)
      .set({ nextRenewalAt: past, expiresAt: past })
      .where(eq(entitlements.id, entitlement.id))
      .returning()
    const before = await balance(buyer)
    const service = container.resolve('entitlementRenewalService')
    const result = await Promise.all([service.renew(due!), service.renew(due!)])
    expect(result.filter(Boolean)).toEqual([{ success: true }])
    expect(await balance(buyer)).toBe(before - 120)
    const path = '/entitlements/' + entitlement.id
    expect((await other.request(path + '/cancel-renewal', 'POST', {})).status).toBe(403)
    expect(await (await buyer.request(path + '/cancel-renewal', 'POST', {})).json()).toMatchObject({
      renewalCancelled: true,
      entitlement: { nextRenewalAt: null, isActive: true },
    })
    expect(await service.renew(due!)).toBeNull()
  })

  async function markDue(id: string) {
    const past = new Date(Date.now() - 2000)
    const [due] = await db
      .update(entitlements)
      .set({ expiresAt: past, nextRenewalAt: past })
      .where(eq(entitlements.id, id))
      .returning()
    return due!
  }
  it('retains each paid period, rejects repurchase while due and refunds only the latest term', async () => {
    const row = await product()
    const before = await balance(buyer)
    const { order, entitlement } = await buy(row.id, true)
    const base = '/entitlements/' + entitlement.id
    const lookup = (id: string, person = buyer) => person.request('/entitlements/by-order/' + id)
    const worker = container.resolve('entitlementRenewalService')
    for (let n = 0; n < 2; n++) {
      const due = await markDue(entitlement.id)
      const [direct, cart, automatic] = await Promise.all([
        purchase(row.id),
        buyer.request('/shops/' + shopId + '/orders', 'POST', {
          items: [{ productId: row.id, quantity: 1 }],
          expectedAmount: 120,
          idempotencyKey: randomUUID(),
        }),
        worker.renew(due),
      ])
      expect([direct.status, cart.status]).toEqual([409, 409])
      expect(automatic).toEqual({ success: true })
    }
    expect(await balance(buyer)).toBe(before - 360)
    const path = base + '/periods'
    const history = await (await buyer.request(path)).json()
    expect(history).toHaveLength(3)
    const [latest, prior, original] = history
    expect(original).toMatchObject({
      orderId: order.id,
      paidAmount: 120,
      kind: 'purchase',
      refundedAmount: 0,
    })
    expect(latest.kind).toBe('renewal')
    expect(prior.kind).toBe('renewal')
    expect((await other.request(path)).status).toBe(403)
    expect((await other.request(base + '/periods?limit=0')).status).toBe(400)
    expect((await lookup(prior.orderId, other)).status).toBe(403)
    expect(await (await seller.request(path + '?limit=1&offset=1')).json()).toEqual([prior])
    for (const period of history) {
      expect(await (await lookup(period.orderId)).json()).toMatchObject({
        id: entitlement.id,
        order: { id: period.orderId },
      })
      expect(period.startsAt).toBeTruthy()
      expect(period.expiresAt).toBeTruthy()
    }
    const merchantRefund = (id: string) =>
      seller.request('/shops/' + shopId + '/orders/' + id + '/status', 'PUT', {
        status: 'refunded',
      })
    expect((await merchantRefund(prior.orderId)).status).toBe(409)
    expect((await merchantRefund(order.id)).status).toBe(409)
    expect((await buyer.request(base + '/cancel', 'POST', {})).status).toBe(200)
    expect(await balance(buyer)).toBe(before - 240)
    expect(await (await buyer.request(path)).json()).toMatchObject([
      { orderId: latest.orderId, status: 'refunded', refundedAmount: 120 },
      prior,
      original,
    ])
    expect(await (await lookup(latest.orderId)).json()).toMatchObject({
      status: 'cancelled',
      isActive: false,
    })
  })
  it('stops rather than debiting an untraceable renewal and allows a new explicit purchase', async () => {
    const row = await product()
    const { order, entitlement } = await buy(row.id, true)
    await db
      .update(settlementLines)
      .set({ sellerUserId: other.id })
      .where(eq(settlementLines.sourceId, order.id))
    const before = await balance(buyer)
    const due = await markDue(entitlement.id)
    const result = await container.resolve('entitlementRenewalService').renew(due)
    expect(result).toEqual({ success: false, error: 'RENEWAL_PAYMENT_REVIEW_REQUIRED' })
    expect(await balance(buyer)).toBe(before)
    const path = '/entitlements/' + entitlement.id
    expect(await (await buyer.request(path)).json()).toMatchObject({
      status: 'renewal_failed',
      isActive: false,
      nextRenewalAt: null,
    })
    expect(await (await buyer.request(path + '/periods')).json()).toHaveLength(1)
    expect((await buy(row.id)).entitlement.id).not.toBe(entitlement.id)
  })
  it('does not charge a malformed early renewal that would interrupt the current term', async () => {
    const row = await product()
    const { entitlement } = await buy(row.id, true)
    const before = await balance(buyer)
    const [due] = await db
      .update(entitlements)
      .set({ nextRenewalAt: new Date(Date.now() - 1000) })
      .where(eq(entitlements.id, entitlement.id))
      .returning()
    expect(await container.resolve('entitlementRenewalService').renew(due!)).toBeNull()
    expect(await balance(buyer)).toBe(before)
    expect(
      (await container.resolve('entitlementService').getDueRenewals()).some(
        (r) => r.id === entitlement.id,
      ),
    ).toBe(false)
  })

  it('upgrades verified order links without guessing old term dates or accepting an unbacked receipt', async () => {
    const { entitlement } = await buy((await product()).id, true)
    const worker = container.resolve('entitlementRenewalService')
    for (let n = 0; n < 3; n++)
      expect(await worker.renew(await markDue(entitlement.id))).toEqual({ success: true })
    const [active, unpaid, early, first] = await (
      await buyer.request('/entitlements/' + entitlement.id + '/periods')
    ).json()
    const isolated = await accountFixture('https://cloud.test', [
      'orders',
      'entitlements',
      'order_items',
      'wallets',
      'wallet_transactions',
      'economy_audit_events',
    ])
    try {
      const q = isolated.client
      await q`insert into entitlements select * from public.entitlements where id=${entitlement.id}`
      await q`insert into orders select * from public.orders where buyer_id=${buyer.id}`
      await q`insert into order_items select * from public.order_items where order_id in (select id from orders)`
      await q`insert into wallets select * from public.wallets where user_id=${buyer.id}`
      await q`insert into wallet_transactions select * from public.wallet_transactions where wallet_id in (select id from wallets) and reference_id<>${unpaid.orderId}`
      await q`insert into economy_audit_events select * from public.economy_audit_events where scope_id=${entitlement.id}`
      const ddl = await readFile(
        new URL('../src/db/migrations/0192_entitlement_periods.sql', import.meta.url),
        'utf8',
      )
      await q.begin(async (tx) => {
        for (const part of ddl.split('--> statement-breakpoint')) await tx.unsafe(part)
      })
      const restored =
        await q`select order_id,kind,starts_at,expires_at from entitlement_periods order by paid_at desc`
      expect(restored.map((r) => r.order_id)).toEqual([
        active.orderId,
        early.orderId,
        first.orderId,
      ])
      expect(new Date(restored[0]!.expires_at).toISOString()).toBe(active.expiresAt)
      expect(restored[1]!).toMatchObject({ kind: 'renewal', starts_at: null, expires_at: null })
      expect(restored[2]!).toMatchObject({ kind: 'purchase', starts_at: null, expires_at: null })
    } finally {
      await isolated.close()
    }
  })
  it('serializes independent refund decisions, rejects over-refunds and restores a rejected claim', async () => {
    const { entitlement, order } = await buy((await product()).id)
    const create = () =>
      seller.request('/entitlements/' + entitlement.id + '/refund-requests', 'POST', {
        reason: 'Service withdrawn',
      })
    const review = async (
      id: string,
      approved: boolean,
      refundAmount: number,
      reviewer = operator,
    ) =>
      reviewer.request('/entitlement-review/' + id + '/decision', 'POST', {
        approved,
        refundAmount,
      })
    const first = await create()
    expect(first.status).toBe(201)
    const id = (await first.json()).id
    expect((await create()).status).toBe(409)
    expect((await review(id, true, 120, buyer)).status).toBe(403)
    expect((await review(id, true, 121)).status).toBe(409)
    expect((await review(id, false, 0)).status).toBe(200)
    const next = (await (await create()).json()).id
    const before = await balance(buyer)
    const both = await Promise.all([review(next, true, 50), review(next, true, 50)])
    expect(both.map((r) => r.status).sort()).toEqual([200, 409])
    expect(await balance(buyer)).toBe(before + 50)
    const [line] = await db
      .select()
      .from(settlementLines)
      .where(eq(settlementLines.sourceId, order.id))
    expect(line?.netAmount).toBe(70)
  })
  it('rolls back debit and grants on failure and commits a retry once', async () => {
    const row = await product({ shopId: teamStore, billingMode: 'one_time' })
    const path = '/shops/' + teamStore + '/orders'
    const payload = {
      items: [{ productId: row.id, quantity: 1 }],
      idempotencyKey: randomUUID(),
      expectedAmount: 120,
    }
    const before = await balance(buyer)
    const mock = vi
      .spyOn(container.resolve('settlementService'), 'createLine')
      .mockRejectedValueOnce(Error('simulated seller outage'))
    try {
      expect((await buyer.request(path, 'POST', payload)).status).toBe(500)
    } finally {
      mock.mockRestore()
    }
    expect(await balance(buyer)).toBe(before)
    expect(
      await db.select().from(entitlements).where(eq(entitlements.productId, row.id)),
    ).toHaveLength(0)
    const created = await buyer.request(path, 'POST', payload)
    const receipt = await created.json()
    expect(created.status, JSON.stringify(receipt).slice(0, 130)).toBe(201)
    expect(receipt.status).toBe('completed')
    expect((await (await buyer.request(path, 'POST', payload)).json()).id).toBe(receipt.id)
    expect(
      (
        await buyer.request(path, 'POST', {
          ...payload,
          items: [{ productId: row.id, quantity: 2 }],
        })
      ).status,
    ).toBe(409)
    expect(await balance(buyer)).toBe(before - 120)
    const reverse = async () => {
      const res = await seller.request(
        '/shops/' + teamStore + '/orders/' + receipt.id + '/status',
        'PUT',
        { status: 'refunded' },
      )
      expect(res.status).toBe(200)
    }
    await Promise.all([reverse(), reverse()])
    expect(await balance(buyer)).toBe(before)
    expect(
      await db
        .select()
        .from(walletTransactions)
        .where(
          and(
            eq(walletTransactions.referenceId, receipt.id),
            eq(walletTransactions.type, 'refund'),
          ),
        ),
    ).toHaveLength(1)
    expect(await db.select().from(orders).where(eq(orders.id, receipt.id))).toMatchObject([
      { status: 'refunded' },
    ])
  })
  it('keeps names scoped to one issuer and applies every time bound on all account reads', async () => {
    const { entitlement } = await buy((await product()).id)
    const target = '&resourceType=template&resourceId=' + entitlement.resourceId
    const query = '/access?shopId=' + shopId + target
    expect((await buyer.request('/access?' + target.slice(1))).status).toBe(400)
    expect(await (await buyer.request('/access?shopId=' + teamStore + target)).json()).toEqual({
      allowed: false,
    })
    const assertState = async (active: boolean) => {
      expect(await (await buyer.request(query)).json()).toEqual({ allowed: active })
      const response = await buyer.request('/entitlements/' + entitlement.id + '/verify')
      expect(await response.json()).toMatchObject({ active })
      expect(await (await buyer.request('/entitlements')).json()).toContainEqual(
        expect.objectContaining({ id: entitlement.id, usable: active }),
      )
    }
    const past = new Date(Date.now() - 5000),
      future = new Date(Date.now() + 360000)
    for (const state of [
      { startsAt: future },
      { startsAt: past, revokedAt: past },
      { revokedAt: null, cancelledAt: past },
      { cancelledAt: null, expiresAt: past },
    ]) {
      await db.update(entitlements).set(state).where(eq(entitlements.id, entitlement.id))
      await assertState(false)
    }
    await db
      .update(entitlements)
      .set({ expiresAt: future })
      .where(eq(entitlements.id, entitlement.id))
    await db.insert(entitlements).values(
      Array.from({ length: 14 }, () => ({
        userId: buyer.id,
        shopId,
        resourceType: 'template',
        resourceId: entitlement.resourceId,
        status: 'expired' as const,
      })),
    )
    await assertState(true)
    await Promise.all([
      container.resolve('entitlementProvisionerService').provision(entitlement.id),
      db
        .update(entitlements)
        .set({
          metadata: sql`coalesce(${entitlements.metadata},'{}'::jsonb) || '{"note":"retain"}'::jsonb`,
        })
        .where(eq(entitlements.id, entitlement.id)),
    ])
    expect(
      (await container.resolve('entitlementService').getEntitlement(entitlement.id)).metadata,
    ).toMatchObject({ note: 'retain', provisioning: { status: 'provisioned' } })
  })
  it('prevents a shop from selling another creator’s file or OAuth application', async () => {
    const [foreignTeam] = await db
      .insert(servers)
      .values({ name: 'Other team', ownerId: other.id, inviteCode: randomUUID().slice(0, 8) })
      .returning()
    const [space] = await db
      .insert(workspaces)
      .values({ serverId: foreignTeam!.id, name: 'Private' })
      .returning()
    const [file] = await db
      .insert(workspaceNodes)
      .values({ workspaceId: space!.id, kind: 'file', name: 'untitled', path: '/untitled' })
      .returning()
    const [app] = await db
      .insert(oauthApps)
      .values({
        userId: other.id,
        name: 'Foreign',
        clientId: randomUUID(),
        clientSecretHash: 'test-only',
      })
      .returning()
    const before = await balance(buyer)
    for (const [resourceType, resourceId] of [
      ['workspace_file', file!.id],
      ['external_app', app!.clientId + ':premium'],
    ]) {
      const row = await product({
        entitlementConfig: [{ resourceType, resourceId, capability: 'use' }],
      })
      const response = await purchase(row.id, randomUUID(), false)
      expect(response.status).toBe(403)
      expect(await response.json()).toMatchObject({ code: 'ENTITLEMENT_ISSUER_FORBIDDEN' })
      const crossCart = await product({
        shopId: teamStore,
        billingMode: 'one_time',
        entitlementConfig: [{ resourceType, resourceId, capability: 'use' }],
      })
      const cart = await buyer.request('/shops/' + teamStore + '/orders', 'POST', {
        items: [{ productId: crossCart.id, quantity: 1 }],
        idempotencyKey: randomUUID(),
        expectedAmount: 120,
      })
      expect(cart.status).toBe(403)
    }
    expect(await balance(buyer)).toBe(before)
  })
  it.runIf(process.env.SHADOW_TEST_OBJECT_STORE === '1')(
    'delivers the original bytes and immediately stops delivery on transfer or revocation',
    async () => {
      const media = container.resolve('mediaService')
      const original = Buffer.from([0, 1, 253, 254, 255])
      const stored = await media.putPrivateObject('paid/' + randomUUID(), original)
      try {
        const [team] = await db
          .insert(servers)
          .values({ name: 'Assets', ownerId: seller.id, inviteCode: randomUUID().slice(0, 8) })
          .returning()
        const [space] = await db
          .insert(workspaces)
          .values({ serverId: team!.id, name: 'Studio' })
          .returning()
        const [file] = await db
          .insert(workspaceNodes)
          .values({
            workspaceId: space!.id,
            kind: 'file',
            name: '模板.html',
            path: '/template',
            mime: 'text/html',
            contentRef: stored.contentRef,
          })
          .returning()
        const row = await product({
          billingMode: 'one_time',
          entitlementConfig: [
            { resourceType: 'workspace_file', resourceId: file!.id, capability: 'download' },
          ],
        })
        const { entitlement } = await buy(row.id)
        const path = '/entitlements/' + entitlement.id + '/download'
        await container.resolve('serverDao').addMember(team!.id, seller.id, 'owner')
        const api = createApp(container)
        const issueDevice = async (who: Account) =>
          container
            .resolve('accountCredentials')
            .createSessionTokens((await container.resolve('userDao').findById(who.id))!)
        const device = await issueDevice(buyer)
        const sellerDevice = await issueDevice(seller)
        const send = (token: string, path: string, method = 'GET', body?: unknown) =>
          api.request('/api/' + path, {
            method,
            headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
          })
        const change = (method: string, body?: unknown) =>
          send(
            sellerDevice.accessToken,
            'servers/' + team!.id + '/workspace/files/' + file!.id,
            method,
            body,
          )
        for (const req of [change('DELETE'), change('PATCH', { contentRef: null })]) {
          const response = await req
          expect(response.status).toBe(409)
          expect(await response.json()).toMatchObject({ code: 'WORKSPACE_FILE_IN_USE' })
        }
        const open = async (token: string) => {
          const res = await send(token, 'paid-files/' + file!.id + '/open', 'POST')
          const data = await res.json()
          expect(res.status, data.code).toBe(201)
          return () =>
            api.request(data.viewerUrl, { headers: { 'x-paid-file-grant-token': data.grantToken } })
        }
        const view = await open(device.accessToken)
        const inline = await view()
        expect(inline.status).toBe(200)
        expect(inline.headers.get('content-security-policy')).toContain('sandbox')
        expect(Buffer.from(await inline.arrayBuffer())).toEqual(original)
        const p = await send(device.accessToken, 'tokens', 'POST', {
          name: 'Asset receipt',
          scope: '*',
        })
        expect(p.status).toBe(201)
        const pat = await p.json()
        const viaToken = await open(pat.token)
        expect((await viaToken()).status).toBe(200)
        expect((await send(device.accessToken, 'tokens/' + pat.id, 'DELETE')).ok).toBe(true)
        expect((await viaToken()).status).toBe(403)
        expect((await view()).status).toBe(200)
        expect((await buyer.request('/api/v1/sessions/' + device.sessionId, 'DELETE')).ok).toBe(
          true,
        )
        expect((await view()).status).toBe(403)
        const response = await buyer.request(path)
        expect(response.status).toBe(200)
        expect(response.headers.get('content-type')).toBe('application/octet-stream')
        expect(response.headers.get('content-disposition')).toContain('attachment')
        expect(Buffer.from(await response.arrayBuffer())).toEqual(original)
        expect((await other.request(path)).status).toBe(404)
        await db.update(servers).set({ ownerId: other.id }).where(eq(servers.id, team!.id))
        expect((await buyer.request(path)).status).toBe(403)
        await db.update(servers).set({ ownerId: seller.id }).where(eq(servers.id, team!.id))
        expect((await buyer.request(path)).status).toBe(200)
        const read = media.getFileBuffer.bind(media)
        const spy = vi.spyOn(media, 'getFileBuffer').mockImplementationOnce(async (ref) => {
          const bytes = await read(ref)
          await db
            .update(entitlements)
            .set({ revokedAt: new Date() })
            .where(eq(entitlements.id, entitlement.id))
          return bytes
        })
        try {
          expect((await buyer.request(path)).status).toBe(403)
          expect(spy).toHaveBeenCalledTimes(1)
          expect((await buyer.request(path)).status).toBe(403)
          expect(spy).toHaveBeenCalledTimes(1)
          expect((await change('DELETE')).status).toBe(200)
        } finally {
          spy.mockRestore()
        }
      } finally {
        await media.deletePrivateObject(stored.contentRef)
      }
    },
  )

  const serviceTerms = () => ({
    billingMode: 'one_time' as const,
    entitlementConfig: { resourceType: 'service', resourceId: randomUUID(), capability: 'use' },
  })
  const receipt = async (id: string) => {
    const lines = await db.select().from(settlementLines).where(eq(settlementLines.sourceId, id))
    expect(lines).toHaveLength(1)
    return lines[0]!
  }
  const complete = (id: string) => buyer.request('/orders/' + id + '/complete', 'POST', {})
  it('reserves payment at checkout and never redirects an in-progress service sale on Space transfer', async () => {
    const sale = await product({ ...serviceTerms(), shopId: teamStore })
    const purchasePath = '/shops/' + teamStore + '/products/' + sale.id + '/purchase'
    const checkout = (as = buyer) =>
      as.request(purchasePath, 'POST', { idempotencyKey: randomUUID(), expectedAmount: 120 })
    const sold = await checkout()
    expect(sold.status).toBe(201)
    const { order, entitlement } = await sold.json()
    const preview = '/commerce/offers/' + entitlement.offerId + '/checkout-preview'
    const sellerPreview = () => seller.request(preview + '?viewerUserId=' + buyer.id)
    expect((await sellerPreview()).status).toBe(200)
    expect((await (await buyer.request(preview)).json()).offer.available).toBe(true)
    const reserved = await receipt(order.id)
    expect(reserved).toMatchObject({
      sellerUserId: seller.id,
      heldAmount: 114,
      netAmount: 114,
      status: 'held',
    })
    await db.update(servers).set({ ownerId: other.id }).where(eq(servers.id, serverId))
    try {
      expect((await checkout()).status).toBe(409)
      expect((await sellerPreview()).status).toBe(403)
      expect((await (await buyer.request(preview)).json()).offer.available).toBe(false)
      const cards = await container.resolve('commerceOfferService').forConversation({
        userId: seller.id,
        channelId: randomUUID(),
        scope: { kind: 'channel', serverId },
        limit: 50,
        offset: 0,
      })
      expect(cards.items.map((c) => c.offer.id)).not.toContain(entitlement.offerId)
      const results = await Promise.all(Array.from({ length: 4 }, () => complete(order.id)))
      expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200])
      expect(await receipt(order.id)).toMatchObject({
        id: reserved.id,
        sellerUserId: seller.id,
        heldAmount: 0,
        status: 'settled',
      })
      expect(
        (
          await buyer.request('/shops/' + teamStore + '/orders', 'POST', {
            idempotencyKey: randomUUID(),
            items: [{ productId: sale.id, quantity: 1 }],
            expectedAmount: 120,
          })
        ).status,
      ).toBe(409)
    } finally {
      await db.update(servers).set({ ownerId: seller.id }).where(eq(servers.id, serverId))
    }
  })
  it('guards deferred completion against suspension, stale holds and duplicate payout', async () => {
    const item = await product(serviceTerms())
    const { order } = await buy(item.id)
    const claim = await receipt(order.id)
    const queue = '/admin/commerce/orders/review?orderId=' + order.id
    const review = async () => {
      const response = await operator.request(queue)
      expect(response.status).toBe(200)
      return (await response.json()).items
    }
    expect((await buyer.request(queue)).status).toBe(403)
    expect(await review()).toEqual([])
    await db
      .update(settlementLines)
      .set({ sourceId: 'old-' + order.id })
      .where(eq(settlementLines.id, claim.id))
    const missing = await review()
    expect(missing).toEqual([
      expect.objectContaining({ issue: 'missing_reservation', orderId: order.id }),
    ])
    expect(JSON.stringify(missing)).not.toMatch(/address|phone|recipient|sellerNote/i)
    expect((await complete(order.id)).status).toBe(409)
    await db
      .update(settlementLines)
      .set({ sourceId: order.id })
      .where(eq(settlementLines.id, claim.id))
    expect(await review()).toEqual([])
    const before = await balance(seller)
    const start = await balance(buyer)
    const another = await product(serviceTerms())
    const status = () =>
      seller.request('/shops/' + shopId + '/orders/' + order.id + '/status', 'PUT', {
        status: 'delivered',
      })
    expect((await status()).status).toBe(200)
    await db
      .update(settlementLines)
      .set({ errorCode: 'operator_review' })
      .where(eq(settlementLines.id, claim.id))
    expect((await complete(order.id)).status).toBe(409)
    expect(await review()).toEqual([expect.objectContaining({ issue: 'invalid_reservation' })])
    await db
      .update(settlementLines)
      .set({ errorCode: claim.errorCode })
      .where(eq(settlementLines.id, claim.id))
    await db.update(users).set({ economyStatus: 'frozen' }).where(eq(users.id, seller.id))
    try {
      expect((await purchase(another.id, randomUUID(), false)).status).toBe(403)
      expect(await balance(buyer)).toBe(start)
      expect((await complete(order.id)).status).toBe(200)
      expect(await receipt(order.id)).toMatchObject({
        id: claim.id,
        status: 'pending',
        heldAmount: 0,
      })
      expect((await seller.request('/economy/settlements/settle', 'POST', {})).status).toBe(403)
      expect(await balance(seller)).toBe(before)
    } finally {
      await db.update(users).set({ economyStatus: 'normal' }).where(eq(users.id, seller.id))
    }
    const posted = await Promise.all(
      [1, 2].map(async () =>
        (await seller.request('/economy/settlements/settle', 'POST', {})).json(),
      ),
    )
    expect(
      posted.flatMap((batch) => batch.settlements ?? []).filter((line) => line.id === claim.id),
    ).toHaveLength(1)
    expect(await receipt(order.id)).toMatchObject({
      id: claim.id,
      status: 'settled',
      netAmount: 114,
    })
  })
  it('holds disputed orders until a decision, then refunds the buyer and pays only the retained share', async () => {
    const { order, entitlement } = await buy((await product(serviceTerms())).id)
    const before = await balance(buyer),
      merchant = await balance(seller)
    const request = await seller.request(
      '/entitlements/' + entitlement.id + '/refund-requests',
      'POST',
      { reason: 'Partial completion' },
    )
    expect(request.status).toBe(201)
    expect((await complete(order.id)).status).toBe(409)
    const review = await operator.request(
      '/entitlement-review/' + (await request.json()).id + '/decision',
      'POST',
      { approved: true, refundAmount: 40 },
    )
    expect(review.status).toBe(200)
    expect(await receipt(order.id)).toMatchObject({
      sellerUserId: seller.id,
      heldAmount: 0,
      netAmount: 76,
      status: 'settled',
      refundAmount: 38,
    })
    expect(await balance(seller)).toBe(merchant + 76)
    expect(await balance(buyer)).toBe(before + 40)
    expect((await complete(order.id)).status).toBe(200)
    expect(await balance(seller)).toBe(merchant + 76)
  })
  it('returns all reserved payments on unfulfilled orders and keeps cancelled receipts idempotent', async () => {
    const before = await balance(buyer)
    const { order } = await buy((await product(serviceTerms())).id)
    const path = '/orders/' + order.id
    const cancellations = await Promise.all(
      [1, 2].map(() => buyer.request(path + '/cancel', 'POST', {})),
    )
    expect(cancellations.map((r) => r.status)).toEqual([200, 200])
    const [one, two] = await Promise.all(cancellations.map((r) => r.json()))
    expect(two).toEqual(one)
    expect(one).toMatchObject({ id: order.id, status: 'cancelled' })
    expect((await other.request(path + '/cancel', 'POST', {})).status).toBe(403)
    expect(
      await db
        .select()
        .from(walletTransactions)
        .where(
          and(eq(walletTransactions.referenceId, order.id), eq(walletTransactions.type, 'refund')),
        ),
    ).toHaveLength(1)
    expect(await balance(buyer)).toBe(before)
    expect(await receipt(order.id)).toMatchObject({
      status: 'reversed',
      netAmount: 0,
      heldAmount: 0,
    })
    expect((await complete(order.id)).status).toBe(400)
  })
})
