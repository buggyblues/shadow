import { randomUUID } from 'node:crypto'
import { and, eq, inArray } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '../src/db'
import {
  commerceIdempotencyKeys,
  paymentOrders,
  paymentReversals,
  paymentProviderEvents,
  users,
  walletTransactions,
  wallets,
  riskCases,
} from '../src/db/schema'
import { stripe, STRIPE_WEBHOOK_SECRET } from '../src/infrastructure/stripe'
import { createApp } from '../src/bootstrap/application'
import { businessFixture } from './fixtures/business'

vi.mock('../src/infrastructure/stripe', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/infrastructure/stripe')>()
  const { default: Stripe } = await import('stripe')
  return {
    ...original,
    stripe: new Stripe('sk_test_local_only'),
    stripePublishableKey: (key: string | undefined) => original.stripePublishableKey(key, 'test'),
    STRIPE_WEBHOOK_SECRET: 'whsec_local_only',
  }
})

describe.runIf(Boolean(process.env.DATABASE_URL))('account billing', () => {
  const { account, container, call } = businessFixture()
  const ledger = container.resolve('ledgerService')
  const eventIds: string[] = []
  let buyer: Awaited<ReturnType<typeof account>>
  let other: typeof buyer, admin: typeof buyer
  const extra: string[] = []
  beforeAll(async () => {
    vi.stubEnv('SHADOW_SIGNUP_REWARDS', '0')
    vi.stubEnv('STRIPE_OPERATOR_REFUNDS', '')
    vi.stubEnv('STRIPE_PUBLISHABLE_KEY', 'pk_test_localonly')
    buyer = await account()
    other = await account()
    admin = await account()
    await db.update(users).set({ isAdmin: true }).where(eq(users.id, admin.id))
  })
  afterEach(() => vi.restoreAllMocks())
  afterAll(async () => {
    vi.unstubAllEnvs()
    await db
      .delete(paymentProviderEvents)
      .where(inArray(paymentProviderEvents.providerEventId, eventIds))
    const ids = [buyer.id, other.id, admin.id, ...extra]
    await db.delete(riskCases).where(inArray(riskCases.userId, ids))
    await db.delete(users).where(inArray(users.id, ids))
  })
  async function deliver(
    type: string,
    object: Record<string, unknown>,
    id = randomUUID(),
    valid = true,
  ) {
    const body = { id, type, data: { object } }
    eventIds.push(id)
    const signature = stripe.webhooks.generateTestHeaderString({
      payload: JSON.stringify(body),
      secret: valid ? STRIPE_WEBHOOK_SECRET : 'invalid',
    })
    return call('', '/api/v1/webhooks/stripe', 'POST', body, { 'stripe-signature': signature })
  }
  it('uses one wallet for concurrent first credits and rolls back a failed first posting', async () => {
    const { id: userId } = await account()
    extra.push(userId)
    const dao = container.resolve('walletDao')
    const input = {
      userId,
      amount: 7,
      type: 'reward' as const,
      referenceType: 'test',
      referenceId: randomUUID(),
    }
    expect(await dao.findByUserId(userId)).toBeNull()
    await expect(
      db.transaction(async (tx) => {
        await ledger.credit(input, tx)
        expect((await dao.findByUserId(userId, tx))?.balance).toBe(7)
        throw Error('cancel first posting')
      }),
    ).rejects.toThrow('cancel first posting')
    expect(await dao.findByUserId(userId)).toBeNull()
    const credits = Array.from({ length: 8 }, () => ({ ...input, referenceId: randomUUID() }))
    const [balances, view] = await Promise.all([
      Promise.all(credits.map((entry) => ledger.credit(entry))),
      container.resolve('walletService').getWallet(userId),
    ])
    expect(balances.sort((a, b) => a - b)).toEqual(credits.map((_, i) => (i + 1) * 7))
    const rows = await db.select().from(wallets).where(eq(wallets.userId, userId))
    expect(rows).toMatchObject([{ id: view.id, balance: 56, frozenAmount: 0 }])
    const { items: history, total, nextOffset } = await dao.getTransactions(view.id, 20, 0)
    expect(total).toBe(credits.length)
    expect(nextOffset).toBeNull()
    const first = await dao.getTransactions(view.id, 2, 0, { direction: 'income' })
    expect(first).toEqual({ items: history.slice(0, 2), total: credits.length, nextOffset: 2 })
    expect(await dao.getTransactions(view.id, 2, credits.length + 1)).toEqual({
      items: [],
      total: credits.length,
      nextOffset: null,
    })
    expect(await dao.getTransactions(view.id, 2, 0, { direction: 'expense' })).toEqual({
      items: [],
      total: 0,
      nextOffset: null,
    })
    expect(history.map((row) => row.referenceId).sort()).toEqual(
      credits.map((entry) => entry.referenceId).sort(),
    )
    expect(history.map((row) => row.balanceAfter).sort((a, b) => a - b)).toEqual(balances)
  })

  it('commits balances and reference entries atomically under conflicting debits', async () => {
    const userId = other.id
    const input = {
      userId,
      amount: 25,
      type: 'reward' as const,
      referenceType: 'test',
      referenceId: randomUUID(),
    }
    const initial = (await ledger.getWallet(userId)).balance
    await ledger.credit(input)
    await expect(ledger.credit(input)).rejects.toThrow()
    expect((await ledger.getWallet(userId)).balance).toBe(initial + 25)
    await expect(ledger.debit({ userId, amount: 0.5 })).rejects.toThrow()
    const results = await Promise.allSettled(
      [1, 2].map(() => ledger.debit({ userId, amount: initial + 25 })),
    )
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect((await ledger.getWallet(userId)).balance).toBe(0)
  })
  it('verifies signatures, binds amount and owner, retries rolled back events, resists reordering and concurrent confirmation', async () => {
    const userId = buyer.id
    const initial = (await ledger.getWallet(userId)).balance
    const pi = {
      id: 'pi_' + randomUUID(),
      client_secret: 'local_' + randomUUID(),
      status: 'succeeded',
      amount_received: 1000,
      currency: 'usd',
      metadata: { userId },
    }
    const create = vi.spyOn(stripe.paymentIntents, 'create').mockResolvedValue(pi as never)
    const retrieve = vi.spyOn(stripe.paymentIntents, 'retrieve').mockResolvedValue(pi as never)
    const input = { tier: '1000', idempotencyKey: randomUUID() }
    const createPath = '/recharge/create-intent'
    const first = await buyer.request(createPath, 'POST', input)
    expect(first.status).toBe(201)
    const value = await first.json()
    expect(value.clientSecret).toBe(pi.client_secret)
    expect(await (await buyer.request(createPath, 'POST', input)).json()).toEqual(value)
    expect((await buyer.request(createPath, 'POST', { ...input, tier: '3000' })).status).toBe(409)
    expect(create).toHaveBeenCalledTimes(1)
    const [cache] = await db
      .select()
      .from(commerceIdempotencyKeys)
      .where(eq(commerceIdempotencyKeys.key, input.idempotencyKey))
    expect(JSON.stringify(cache?.response)).not.toContain(pi.client_secret)
    expect(retrieve).toHaveBeenCalledTimes(1)
    retrieve.mockClear()
    const confirm = { paymentIntentId: pi.id }
    expect((await other.request('/recharge/confirm', 'POST', confirm)).status).toBe(404)
    expect(retrieve).not.toHaveBeenCalled()
    retrieve.mockResolvedValueOnce({ ...pi, status: 'processing' } as never)
    const waiting = await json(buyer.request('/recharge/confirm', 'POST', confirm))
    expect(waiting.status).not.toBe('succeeded')
    expect((await ledger.getWallet(userId)).balance).toBe(initial)
    const success = 'payment_intent.succeeded'
    expect((await deliver(success, pi, randomUUID(), false)).status).toBe(400)
    for (const change of [
      { amount_received: 99 },
      { currency: 'jpy' },
      { metadata: { userId: other.id } },
    ]) {
      expect((await deliver(success, { ...pi, ...change })).status).toBe(500)
    }
    const evt = randomUUID()
    vi.spyOn(ledger, 'credit').mockRejectedValueOnce(new Error('simulated transient failure'))
    expect((await deliver(success, pi, evt)).status).toBe(500)
    expect((await ledger.getWallet(userId)).balance).toBe(initial)
    const result = await Promise.all([
      deliver(success, pi, evt),
      deliver(success, pi, evt),
      deliver(success, pi),
      buyer.request('/recharge/confirm', 'POST', confirm),
    ])
    expect(result.map((r) => r.status)).toEqual([200, 200, 200, 200])
    expect((await deliver(success, { ...pi, currency: 'eur' }, evt)).status).toBe(500)
    await deliver('payment_intent.payment_failed', pi)
    await deliver('payment_intent.canceled', pi)
    const [order] = await db
      .select()
      .from(paymentOrders)
      .where(eq(paymentOrders.stripePaymentIntentId, pi.id))
    expect(order?.status).toBe('succeeded')
    retrieve.mockClear().mockRejectedValue(new Error('Provider offline'))
    const receipt = await json(buyer.request('/recharge/confirm', 'POST', confirm))
    expect(receipt).toMatchObject({
      id: order!.id,
      status: 'succeeded',
      orderNo: value.orderNo,
      shrimpCoinAmount: value.amount.shrimpCoins,
      usdAmount: value.amount.usdCents,
    })
    const full = createApp(container)
    const { accessToken } = await container
      .resolve('accountCredentials')
      .createSessionTokens((await container.resolve('userDao').findById(userId))!)
    const direct = (suffix: string, request?: object) =>
      json(
        full.request('/api/v1/recharge/' + suffix, {
          method: request ? 'POST' : 'GET',
          headers: { authorization: 'Bearer ' + accessToken, 'content-type': 'application/json' },
          body: request ? JSON.stringify(request) : undefined,
        }),
      )
    expect(await direct('confirm', confirm)).toEqual(receipt)
    expect(retrieve).not.toHaveBeenCalled()
    const history = await direct('history')
    expect(history).toMatchObject({ items: [receipt], total: 1, offset: 0, nextOffset: null })
    expect((await direct('orders/' + receipt.id)).order).toEqual(receipt)
    expect(
      (await json(admin.request('/admin/recharge/orders?attentionOnly=false&userId=' + userId)))
        .items,
    ).toEqual([receipt])
    for (const key of ['stripeCustomerId', 'stripePaymentIntentId', 'clientSecret'])
      expect(receipt).not.toHaveProperty(key)

    expect(
      await db
        .select()
        .from(walletTransactions)
        .where(
          and(eq(walletTransactions.referenceId, order!.id), eq(walletTransactions.type, 'topup')),
        ),
    ).toHaveLength(1)
    const dispute = { id: 'dp_local', payment_intent: pi.id }
    await Promise.all([
      deliver('charge.dispute.created', dispute),
      deliver('charge.dispute.created', dispute),
    ])
    await deliver(success, pi)
    expect((await buyer.request('/recharge/history')).status).toBe(200)
    expect(
      (await db.select().from(paymentOrders).where(eq(paymentOrders.id, order!.id)))[0]?.status,
    ).toBe('disputed')
    expect(
      await db.select().from(riskCases).where(eq(riskCases.resourceId, order!.id)),
    ).toHaveLength(1)
    expect((await ledger.getWallet(userId)).balance).toBe(initial + 1000)
  })

  async function json(request: Promise<Response> | Response, status = 200) {
    const response = await request
    const data = await response.json()
    expect(response.status, JSON.stringify(data).slice(0, 130)).toBe(status)
    return data
  }

  async function orderFixture(tier: '1000' | '3000' = '1000', pay = true) {
    const user = await account()
    extra.push(user.id)
    const intent = {
      id: 'pi_' + randomUUID(),
      amount_received: tier === '1000' ? 1000 : 2999,
      currency: 'usd',
      status: 'succeeded',
      metadata: { userId: user.id },
      client_secret: 'local_' + randomUUID(),
    }
    vi.spyOn(stripe.paymentIntents, 'create').mockResolvedValue(intent as never)
    await json(
      user.request('/recharge/create-intent', 'POST', { tier, idempotencyKey: randomUUID() }),
      201,
    )
    if (pay) await json(deliver('payment_intent.succeeded', intent))
    const { items } = await json(user.request('/recharge/history'))
    const id = items[0].id
    const path = '/recharge/orders/' + id
    const audit = () => json(admin.request('/admin/wallet/audit?userId=' + user.id))
    const detail = () => json(user.request(path))
    const refund = (amount: number, status = 'succeeded') => ({
      id: 're_' + randomUUID(),
      payment_intent: intent.id,
      currency: 'usd',
      status,
      amount,
    })
    return { user, intent, id, audit, detail, refund, path }
  }

  it('keeps recharge pages owner-scoped and stable across equal timestamps on both deployments', async () => {
    const person = await account()
    extra.push(person.id)
    const createdAt = new Date()
    const ownIds = [randomUUID(), randomUUID()].sort().reverse()
    await db.insert(paymentOrders).values(
      [...ownIds, randomUUID()].map((id, i) => ({
        id,
        orderNo: 'RC-' + id.slice(0, 26),
        userId: i === 2 ? other.id : person.id,
        createdAt,
        stripeCustomerId: 'customer-' + id,
        stripePaymentIntentId: 'pi_' + id,
        usdAmount: 1000,
        shrimpCoinAmount: 1000,
      })),
    )
    const page = await json(person.request('/recharge/history?limit=1'))
    expect(page).toMatchObject({
      items: [{ id: ownIds[0] }],
      nextOffset: 1,
      total: 2,
      limit: 1,
      offset: 0,
    })
    expect(JSON.stringify(page)).not.toMatch(/stripeCustomerId|stripePaymentIntentId|customer-|pi_/)
    const { accessToken } = await container
      .resolve('accountCredentials')
      .createSessionTokens((await container.resolve('userDao').findById(person.id))!)
    const full = createApp(container)
    const result = await full.request(
      '/api/v1/recharge/history?limit=1&offset=' + page.nextOffset,
      { headers: { authorization: 'Bearer ' + accessToken } },
    )
    expect(result.headers.get('cache-control')).toContain('no-store')
    const last = await json(result)
    expect(last).toMatchObject({
      items: [{ id: ownIds[1] }],
      nextOffset: null,
      total: 2,
      limit: 1,
      offset: 1,
    })
    expect(Object.keys(last.items[0]).sort()).toEqual(Object.keys(page.items[0]).sort())
  })

  it('binds provider leases across failures and refuses ambiguous expired attempts or missing configuration', async () => {
    const path = '/recharge/create-intent'
    const params = { tier: '1000', idempotencyKey: randomUUID() }
    const create = vi
      .spyOn(stripe.paymentIntents, 'create')
      .mockRejectedValueOnce(new Error('private details'))
      .mockResolvedValue({ id: 'pi_' + randomUUID(), client_secret: 'local' } as never)
    for (const key of [
      '',
      'sk_test_wrongfield',
      'rk_live_wrongfield',
      'whsec_wrongfield',
      'pk_live_wrongmode',
      'pk_test_bad secret',
    ]) {
      vi.stubEnv('STRIPE_PUBLISHABLE_KEY', key)
      expect(await json(other.request('/recharge/config'))).toMatchObject({
        available: false,
        stripePublishableKey: '',
      })
      expect(await json(other.request(path, 'POST', params), 503)).toEqual({
        code: 'PAYMENT_SERVICE_UNAVAILABLE',
      })
    }
    vi.stubEnv('STRIPE_PUBLISHABLE_KEY', 'pk_test_localonly')
    expect(await json(other.request('/recharge/config'))).toMatchObject({
      available: true,
      stripePublishableKey: 'pk_test_localonly',
    })
    vi.stubEnv('SUPPORTED_STRIPE_CURRENCIES', 'usd,jpy')
    await json(other.request(path, 'POST', { ...params, currency: 'jpy' }), 400)
    expect(create).not.toHaveBeenCalled()
    expect(await json(other.request(path, 'POST', params), 502)).toEqual({
      code: 'PAYMENT_PROVIDER_UNAVAILABLE',
    })
    await json(other.request(path, 'POST', { ...params, tier: '3000' }), 409)
    await json(other.request(path, 'POST', params), 201)
    expect(create.mock.calls[0]?.[1]).toEqual(create.mock.calls[1]?.[1])
    vi.stubEnv('SUPPORTED_STRIPE_CURRENCIES', 'usd')
    const service = container.resolve('economyIdempotencyService')
    const claim = {
      actorUserId: other.id,
      key: randomUUID(),
      action: 'recharge.create-intent',
      digest: 'test',
    }
    const first = await service.claimExternal(claim)
    await expect(service.claimExternal(claim)).rejects.toMatchObject({
      code: 'ECONOMY_OPERATION_IN_PROGRESS',
    })
    await db
      .update(commerceIdempotencyKeys)
      .set({ updatedAt: new Date(Date.now() - 360000) })
      .where(eq(commerceIdempotencyKeys.key, claim.key))
    const next = await service.claimExternal(claim)
    expect(next.lease).not.toBe(first.lease)
    await expect(
      service.complete({ ...claim, lease: first.lease!, response: {} }),
    ).rejects.toMatchObject({ code: 'PAYMENT_REQUEST_SUPERSEDED' })
    await service.fail({ ...claim, lease: first.lease!, error: 'stale' })
    await expect(service.claimExternal(claim)).rejects.toMatchObject({
      code: 'ECONOMY_OPERATION_IN_PROGRESS',
    })
    await db
      .update(commerceIdempotencyKeys)
      .set({ createdAt: new Date(Date.now() - 86400000) })
      .where(eq(commerceIdempotencyKeys.key, claim.key))
    await expect(service.claimExternal(claim)).rejects.toMatchObject({
      code: 'PAYMENT_RECONCILIATION_REQUIRED',
    })
  })

  it('posts partial and full reversals exactly once even when a refund arrives before its payment', async () => {
    const { user, intent, detail, audit, refund, path } = await orderFixture('3000', false)
    const one = refund(1500)
    await json(deliver('refund.created', one))
    expect((await detail()).order).toMatchObject({
      refundedAmount: 1500,
      reversedCoins: 0,
      status: 'pending',
    })
    await json(deliver('payment_intent.succeeded', intent))
    expect(await audit()).toMatchObject({ balance: 1500, balanceDifference: 0, entryCount: 2 })
    const two = refund(1499, 'pending')
    await json(deliver('refund.created', two))
    expect(await audit()).toMatchObject({ balance: 1500, available: 0, paymentHolds: 1500 })
    await expect(ledger.debit({ userId: user.id, amount: 1 })).rejects.toMatchObject({
      status: 402,
    })
    await expect(
      ledger.settleReservedMicros(
        user.id,
        1000000,
        0,
        'test',
        randomUUID(),
        'model_proxy',
        'usage',
      ),
    ).rejects.toMatchObject({ status: 402 })
    const success = { ...two, status: 'succeeded' }
    await Promise.all(
      ['refund.updated', 'refund.created', 'charge.refund.updated'].map((type) =>
        json(deliver(type, success)),
      ),
    )
    await json(deliver('refund.updated', two))
    await json(deliver('payment_intent.succeeded', intent))
    expect((await detail()).order).toMatchObject({
      refundedAmount: 2999,
      reversedCoins: 3000,
      heldCoins: 0,
    })
    expect(await audit()).toMatchObject({ balance: 0, balanceDifference: 0, entryCount: 3 })
    await json(deliver('refund.created', refund(1)), 500)
    await json(deliver('refund.updated', { ...success, amount: 1498 }), 500)
    await json(deliver('refund.updated', { ...success, currency: 'eur' }), 500)
    await json(deliver('refund.failed', { ...two, status: 'failed' }))
    await json(deliver('refund.updated', success))
    expect(await audit()).toMatchObject({ balance: 1500, entryCount: 4, unattributedHolds: 0 })
    expect((await detail()).entries).toHaveLength(3)
    await json(other.request(path), 404)
    await json(user.request('/admin' + path), 403)
    await json(admin.request('/admin' + path))
  })

  it('reserves disputes, restores won holds, caps overlapping losses and tracks money spent before reversal', async () => {
    const { user, intent, id, audit, detail, refund, path } = await orderFixture()
    const dispute = {
      id: 'dp_' + randomUUID(),
      payment_intent: intent.id,
      currency: 'usd',
      amount: 400,
      status: 'under_review',
    }
    await json(deliver('charge.dispute.created', dispute))
    expect(await audit()).toMatchObject({ balance: 1000, available: 600, paymentHolds: 400 })
    await json(deliver('charge.dispute.closed', { ...dispute, status: 'won' }))
    await json(deliver('charge.dispute.created', dispute))
    expect(await audit()).toMatchObject({ balance: 1000, available: 1000 })
    await ledger.debit({ userId: user.id, amount: 700 })
    const lost = { ...dispute, id: 'dp_' + randomUUID(), amount: 1000, status: 'lost' }
    await json(deliver('charge.dispute.closed', lost))
    const partial = refund(250)
    await json(deliver('refund.created', partial))
    expect((await detail()).order).toMatchObject({
      chargebackAmount: 1000,
      refundedAmount: 250,
      reversedCoins: 300,
      unrecoveredCoins: 700,
    })
    expect(await audit()).toMatchObject({
      balance: 0,
      available: 0,
      frozenAmount: 700,
      balanceDifference: 0,
    })
    const queue = '/admin/recharge/orders?userId=' + user.id
    expect((await json(admin.request(queue))).items[0].id).toBe(id)
    const grant = {
      userId: user.id,
      delta: 800,
      reason: 'restoration for disputed funds',
      idempotencyKey: randomUUID(),
    }
    const adjust = (person: typeof buyer, data = grant) =>
      json(person.request('/admin/wallet/adjustments', 'POST', data), 201)
    await json(user.request('/admin/wallet/adjustments', 'POST', grant), 403)
    await json(
      admin.request('/admin/wallet/adjustments', 'POST', { ...grant, userId: admin.id }),
      403,
    )
    const credits = await Promise.all([adjust(admin), adjust(admin)])
    expect(credits[0]).toEqual(credits[1])
    await json(admin.request('/admin/wallet/adjustments', 'POST', { ...grant, delta: 1 }), 409)
    await json(
      admin.request('/admin/wallet/adjustments', 'POST', {
        ...grant,
        delta: -101,
        idempotencyKey: randomUUID(),
      }),
      402,
    )
    expect(await audit()).toMatchObject({ balance: 800, available: 100, unrecoveredCoins: 700 })
    vi.spyOn(stripe.paymentIntents, 'retrieve').mockResolvedValue(intent as never)
    vi.spyOn(stripe.disputes, 'list').mockReturnValue([lost] as never)
    vi.spyOn(stripe.refunds, 'list').mockReturnValue([partial] as never)
    const command = { reason: 'verify funds after chargeback', idempotencyKey: randomUUID() }
    const reconcile = () => json(admin.request('/admin' + path + '/reconcile', 'POST', command))
    const results = await Promise.all([reconcile(), reconcile()])
    expect(results[0]).toEqual(results[1])
    expect(results[0].order).toMatchObject({
      unrecoveredCoins: 0,
      heldCoins: 0,
      reversedCoins: 1000,
    })
    expect(await audit()).toMatchObject({
      balance: 100,
      available: 100,
      balanceDifference: 0,
      unattributedHolds: 0,
    })
    expect((await json(admin.request(queue))).items).toEqual([])
    expect((await json(admin.request(queue + '&attentionOnly=false'))).items).toHaveLength(1)
    expect(
      (await db.select().from(riskCases).where(eq(riskCases.resourceId, id))).every(
        (r) => r.status === 'resolved',
      ),
    ).toBe(true)
  })

  it('recovers missing callbacks using a complete provider snapshot and rolls back partial results', async () => {
    const { intent, refund, detail, path, audit } = await orderFixture('1000', false)
    const retrieve = vi.spyOn(stripe.paymentIntents, 'retrieve').mockResolvedValue(intent as never)
    const list = vi.spyOn(stripe.refunds, 'list')
    vi.spyOn(stripe.disputes, 'list').mockReturnValue([] as never)
    const reconcile = (status: number) =>
      json(
        admin.request('/admin' + path + '/reconcile', 'POST', {
          reason: 'missing callbacks',
          idempotencyKey: randomUUID(),
        }),
        status,
      )
    list.mockImplementationOnce(() => {
      throw new Error('internal')
    })
    await reconcile(502)
    list.mockReturnValue([refund(500), refund(501)] as never)
    await reconcile(409)
    expect((await detail()).reversals).toHaveLength(0)
    list.mockReturnValue([refund(300)] as never)
    retrieve.mockResolvedValueOnce({ ...intent, amount_received: 15 } as never)
    await reconcile(409)
    expect((await detail()).order.status).toBe('pending')
    await reconcile(200)
    expect(await audit()).toMatchObject({ balance: 700, paymentHolds: 0, entryCount: 2 })
  })

  it('reserves funds before an operator refund, handles the callback arriving first and rejects stale refund totals', async () => {
    const { user, audit, detail, path } = await orderFixture()
    const url = '/admin' + path + '/refund'
    const command = {
      amount: 400,
      expectedRefundedAmount: 0,
      reason: 'customer requested partial refund',
      idempotencyKey: randomUUID(),
    }
    const submit = (data = command, status = 200) => json(admin.request(url, 'POST', data), status)
    const send = vi.spyOn(stripe.refunds, 'create').mockImplementation((async (
      params: Record<string, unknown>,
    ) => {
      expect(await audit()).toMatchObject({ balance: 1000, available: 600, paymentHolds: 400 })
      const snapshot = { ...params, id: 're_' + randomUUID(), currency: 'usd', status: 'succeeded' }
      await json(deliver('refund.updated', snapshot))
      return { ...snapshot, status: 'pending' }
    }) as never)
    vi.stubEnv('STRIPE_OPERATOR_REFUNDS', '')
    await submit(command, 403)
    vi.stubEnv('STRIPE_OPERATOR_REFUNDS', '1')
    await json(user.request(url, 'POST', command), 403)
    await submit({ ...command, amount: 1001 }, 409)
    expect(send).not.toHaveBeenCalled()
    const result = await submit()
    expect(result.order).toMatchObject({ refundedAmount: 400, reversedCoins: 400, heldCoins: 0 })
    expect(result.reversals).toHaveLength(1)
    expect(result.reversals[0]).toMatchObject({ awaitingProvider: false, state: 'succeeded' })
    expect(await submit()).toEqual(result)
    await submit({ ...command, idempotencyKey: randomUUID() }, 409)
    await submit({ ...command, amount: 1 }, 409)
    await ledger.debit({ userId: user.id, amount: 550 })
    await submit({ ...command, idempotencyKey: randomUUID(), expectedRefundedAmount: 400 }, 409)
    expect((await detail()).reversals).toHaveLength(1)
    expect(send).toHaveBeenCalledTimes(1)
    expect(await audit()).toMatchObject({ balance: 50, paymentHolds: 0, balanceDifference: 0 })
  })

  it('holds funds after an ambiguous provider response and retries the same command with a stable provider key', async () => {
    vi.stubEnv('STRIPE_OPERATOR_REFUNDS', '1')
    const { audit, detail, path } = await orderFixture()
    const command = {
      amount: 1000,
      expectedRefundedAmount: 0,
      reason: 'rejected delivery',
      idempotencyKey: randomUUID(),
    }
    const submit = (status: number) =>
      json(admin.request('/admin' + path + '/refund', 'POST', command), status)
    const send = vi
      .spyOn(stripe.refunds, 'create')
      .mockRejectedValueOnce(new Error('timeout'))
      .mockImplementation((async (params: Record<string, unknown>) => ({
        ...params,
        id: 're_' + randomUUID(),
        currency: 'usd',
        status: 'failed',
      })) as never)
    await submit(502)
    expect((await detail()).reversals[0]).toMatchObject({
      awaitingProvider: true,
      state: 'pending',
    })
    expect(await audit()).toMatchObject({ available: 0, balance: 1000 })
    await submit(200)
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0])
    expect((await detail()).reversals[0]).toMatchObject({
      awaitingProvider: false,
      state: 'failed',
    })
    expect(await audit()).toMatchObject({ available: 1000, balance: 1000, entryCount: 1 })
  })

  it('requires provider review to release stale unacknowledged requests and accepts late authoritative proof', async () => {
    vi.stubEnv('STRIPE_OPERATOR_REFUNDS', '1')
    const { intent, audit, detail, path } = await orderFixture()
    const command = {
      amount: 500,
      expectedRefundedAmount: 0,
      reason: 'recover lost response',
      idempotencyKey: randomUUID(),
    }
    const submit = (status: number) =>
      json(admin.request('/admin' + path + '/refund', 'POST', command), status)
    const send = vi.spyOn(stripe.refunds, 'create').mockRejectedValue(new Error('timeout'))
    await submit(502)
    vi.spyOn(stripe.paymentIntents, 'retrieve').mockResolvedValue(intent as never)
    vi.spyOn(stripe.disputes, 'list').mockReturnValue([] as never)
    vi.spyOn(stripe.refunds, 'list').mockReturnValue([] as never)
    const review = () =>
      json(
        admin.request('/admin' + path + '/reconcile', 'POST', {
          reason: 'inspect remote refunds',
          idempotencyKey: randomUUID(),
        }),
      )
    await review()
    expect(await audit()).toMatchObject({ available: 500, balance: 1000 })
    const id = (await detail()).reversals[0].id
    await db
      .update(paymentReversals)
      .set({ createdAt: new Date(Date.now() - 25 * 3600000) })
      .where(eq(paymentReversals.id, id))
    await submit(409)
    expect(send).toHaveBeenCalledTimes(1)
    await review()
    expect(await audit()).toMatchObject({ available: 1000, balance: 1000 })
    const proof = {
      ...send.mock.calls[0]?.[0],
      id: 're_' + randomUUID(),
      currency: 'usd',
      status: 'succeeded',
    }
    await json(deliver('refund.updated', proof))
    expect(await audit()).toMatchObject({ available: 500, balance: 500, paymentHolds: 0 })
  })
})
