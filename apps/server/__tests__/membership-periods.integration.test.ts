import { randomUUID } from 'node:crypto'
import { eq, inArray } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { db } from '../src/db'
import {
  inviteCodes,
  membershipPlans,
  membershipPeriods,
  membershipSubscriptions,
  users,
} from '../src/db/schema'
import { businessFixture } from './fixtures/business'

describe.runIf(process.env.DATABASE_URL)('Paid membership and non-cash rewards', () => {
  const { account, container } = businessFixture()
  type Customer = Awaited<ReturnType<typeof account>>
  const people: string[] = [],
    plans: string[] = []
  const service = container.resolve('subscriptionService')
  let admin: Customer, planId: string
  async function user(coins = 0) {
    const person = await account()
    people.push(person.id)
    if (coins)
      await container
        .resolve('ledgerService')
        .credit({ userId: person.id, type: 'topup', amount: coins })
    return person
  }
  async function json(request: Promise<Response>, status = 200) {
    const response = await request
    const data = await response.json()
    expect(response.status, JSON.stringify(data).slice(0, 180)).toBe(status)
    return data
  }
  const publishData = () => ({
    code: 'demo-' + randomUUID(),
    name: 'Studio membership',
    periodDays: 30,
    priceCoins: 90,
    pricePoints: 180,
    rewardPoints: 15,
    idempotencyKey: randomUUID(),
  })
  async function publish() {
    const data = publishData()
    const create = () => json(admin.request('/admin/membership/plans', 'POST', data), 201)
    const plan = await create()
    plans.push(plan.id)
    expect((await create()).id).toBe(plan.id)
    return plan.id
  }
  const snapshot = (buyer: Customer) => json(buyer.request('/account'))
  const history = (buyer: Customer) => json(buyer.request('/membership/subscriptions'))
  const points = (buyer: Customer) => json(buyer.request('/rewards/points'))
  const adjust = (buyer: Customer, delta: number, key = randomUUID()) =>
    admin.request('/admin/points/adjustments', 'POST', {
      userId: buyer.id,
      reason: 'Test correction',
      delta,
      idempotencyKey: key,
    })
  const purchase = (buyer: Customer, overrides: Record<string, unknown> = {}) =>
    buyer.request('/membership/subscriptions', 'POST', {
      planId,
      method: 'wallet',
      expectedAmount: 90,
      idempotencyKey: randomUUID(),
      ...overrides,
    })
  const consent = (buyer: Customer, id: string, autoRenew: boolean, key = randomUUID()) =>
    buyer.request('/membership/subscriptions/' + id + '/renewal', 'PUT', {
      autoRenew,
      expectedAmount: 90,
      idempotencyKey: key,
    })
  const refund = (user: Customer, id: string, periodId: string, key = randomUUID()) =>
    user.request('/admin/membership/subscriptions/' + id + '/refund', 'POST', {
      periodId,
      idempotencyKey: key,
      reason: 'Refund requested by member',
    })
  async function due(buyer: Customer) {
    const { period, subscription } = (await history(buyer)).items[0]
    const end = new Date(Date.now() - 2000)
    const start = new Date(end.getTime() - 30 * 86400000)
    await db.transaction(async (tx) => {
      await tx
        .update(membershipSubscriptions)
        .set({ startedAt: start, expiresAt: end })
        .where(eq(membershipSubscriptions.id, subscription.id))
      await tx
        .update(membershipPeriods)
        .set({ startsAt: start, endsAt: end })
        .where(eq(membershipPeriods.id, period.id))
    })
  }
  beforeAll(async () => {
    admin = await user()
    await db.update(users).set({ isAdmin: true }).where(eq(users.id, admin.id))
    planId = await publish()
  })
  afterAll(async () => {
    if (people.length) await db.delete(users).where(inArray(users.id, people))
    if (plans.length) await db.delete(membershipPlans).where(inArray(membershipPlans.id, plans))
  })
  it('requires a current operator for pricing and rejects tampered purchases', async () => {
    const buyer = await user()
    expect((await admin.request('/admin/membership/plans')).status).toBe(200)
    expect((await buyer.request('/admin/membership/plans', 'POST', publishData())).status).toBe(403)
    expect((await buyer.request('/admin/membership/subscriptions?userId=' + admin.id)).status).toBe(
      403,
    )
    expect((await purchase(buyer, { expectedAmount: 1 })).status).toBe(409)
    expect((await purchase(buyer, { userId: admin.id })).status).toBe(400)
    expect((await purchase(buyer)).status).toBe(402)
    expect((await history(buyer)).items).toHaveLength(0)
    expect((await purchase(admin)).status).toBe(409)
    expect((await snapshot(buyer)).membership.isMember).toBe(false)
  })
  it('charges once under retries, binds consent and ends access before the next worker pass', async () => {
    const buyer = await user(320)
    const idempotencyKey = randomUUID()
    const buy = () => json(purchase(buyer, { idempotencyKey }), 201)
    const [a, b] = await Promise.all([buy(), buy()])
    expect(a.id).toBe(b.id)
    expect(a.autoRenew).toBe(false)
    expect((await purchase(buyer, { idempotencyKey, autoRenew: true })).status).toBe(409)
    expect((await purchase(buyer)).status).toBe(409)
    expect(await snapshot(buyer)).toMatchObject({
      wallet: { balance: 230 },
      membership: { source: 'subscription', isMember: true },
    })
    expect((await consent(admin, a.id, false)).status).toBe(404)
    const enable = randomUUID()
    expect((await json(consent(buyer, a.id, true, enable))).autoRenew).toBe(true)
    await json(consent(buyer, a.id, false))
    expect((await json(consent(buyer, a.id, true, enable))).autoRenew).toBe(false)
    await due(buyer)
    expect((await snapshot(buyer)).membership.isMember).toBe(false)
    await Promise.all([service.processDue(), service.processDue()])
    expect((await history(buyer)).items[0].subscription).toMatchObject({
      status: 'expired',
      reason: 'user_cancelled',
    })
    expect((await points(buyer)).balance).toBe(15)
    expect((await snapshot(buyer)).wallet.balance).toBe(230)
  })
  it('serializes automatic charges and refunds only the selected current term', async () => {
    const buyer = await user(200)
    const { id } = await json(purchase(buyer, { autoRenew: true }), 201)
    await due(buyer)
    const results = await Promise.all([service.processDue(), service.processDue()])
    expect(results.map((x) => x.failed)).toEqual([0, 0])
    const { items } = await json(
      admin.request('/admin/membership/subscriptions?userId=' + buyer.id),
    )
    expect(items).toHaveLength(2)
    expect(items[0].period).toMatchObject({ renewal: true, autoRenewAuthorized: true })
    expect((await snapshot(buyer)).wallet.balance).toBe(20)
    expect((await refund(admin, id, items[1].period.id)).status).toBe(409)
    expect((await refund(buyer, id, items[0].period.id)).status).toBe(403)
    const key = randomUUID()
    const retry = () => json(refund(admin, id, items[0].period.id, key))
    await Promise.all([retry(), retry()])
    expect((await refund(admin, id, items[0].period.id)).status).toBe(409)
    expect(await snapshot(buyer)).toMatchObject({
      wallet: { balance: 110 },
      membership: { isMember: false },
    })
    expect((await points(buyer)).balance).toBe(15)
  })
  it('keeps points noncash and refunds a redemption to its original ledger only', async () => {
    const buyer = await user(10)
    expect((await adjust(admin, 1)).status).toBe(403)
    expect(
      (
        await buyer.request('/admin/points/adjustments', 'POST', {
          userId: buyer.id,
          delta: 9,
          reason: 'invalid',
          idempotencyKey: randomUUID(),
        })
      ).status,
    ).toBe(403)
    expect((await adjust(buyer, -10)).status).toBe(402)
    const key = randomUUID()
    const add = () => json(adjust(buyer, 200, key), 201)
    const [first, again] = await Promise.all([add(), add()])
    expect(again.id).toBe(first.id)
    expect((await adjust(buyer, 201, key)).status).toBe(409)
    expect(await json(admin.request('/admin/points?userId=' + buyer.id))).toMatchObject({
      balance: 200,
    })
    expect((await buyer.request('/rewards/points?userId=' + admin.id)).status).toBe(400)
    const data = { method: 'points', expectedAmount: 180 }
    expect((await purchase(buyer, { ...data, autoRenew: true })).status).toBe(400)
    const results = await Promise.all([purchase(buyer, data), purchase(buyer, data)])
    expect(results.map((res) => res.status).sort()).toEqual([201, 409])
    expect((await points(buyer)).balance).toBe(20)
    const { subscription, period } = (await history(buyer)).items[0]
    expect(period.rewardPoints).toBe(0)
    expect((await consent(buyer, subscription.id, true)).status).toBe(400)
    await json(refund(admin, subscription.id, period.id))
    const ledger = await points(buyer)
    expect(ledger.balance).toBe(200)
    expect(ledger.items.map((entry: { kind: string }) => entry.kind)).toEqual([
      'refund',
      'redeem',
      'adjustment',
    ])
    expect((await snapshot(buyer)).wallet.balance).toBe(10)
  })
  it('skips renewal after retirement without removing access mid-term', async () => {
    const buyer = await user(300)
    const planId = await publish()
    await json(purchase(buyer, { autoRenew: true, planId }), 201)
    await json(
      admin.request('/admin/membership/plans/' + planId + '/retire', 'POST', {
        reason: 'End of sale',
      }),
    )
    expect((await snapshot(buyer)).membership).toMatchObject({ isMember: true, autoRenew: false })
    const publicList = await json(buyer.request('/membership/plans?limit=100'))
    expect(publicList.items.some((p: { id: string }) => p.id === planId)).toBe(false)
    await due(buyer)
    await service.processDue()
    expect((await history(buyer)).items[0].subscription).toMatchObject({
      reason: 'plan_retired',
      status: 'expired',
    })
    expect((await snapshot(buyer)).wallet.balance).toBe(210)
    expect((await purchase(buyer, { planId })).status).toBe(409)
  })
  it.each([
    'insufficient_balance',
    'account_restricted',
  ])('closes the period without a partial charge on %s', async (reason) => {
    const buyer = await user(reason === 'insufficient_balance' ? 91 : 200)
    await json(purchase(buyer, { autoRenew: true }), 201)
    const before = (await snapshot(buyer)).wallet.balance
    if (reason === 'account_restricted')
      await db.update(users).set({ economyStatus: 'frozen' }).where(eq(users.id, buyer.id))
    await due(buyer)
    const result = await service.processDue()
    expect(result.failed).toBe(0)
    const rows = (await history(buyer)).items
    expect(rows).toHaveLength(1)
    expect(rows[0].subscription).toMatchObject({ status: 'expired', autoRenew: false, reason })
    expect((await snapshot(buyer)).wallet.balance).toBe(before)
  })
  it('claims each invite once, preserving lifetime access and stopping recurring charges', async () => {
    const buyer = await user(200),
      other = await user(200)
    await json(purchase(buyer, { autoRenew: true }), 201)
    const code = randomUUID().replaceAll('-', '').toUpperCase()
    await db.insert(inviteCodes).values({ code, createdBy: admin.id })
    const redeem = (x: Customer) => x.request('/membership/redeem-invite', 'POST', { code })
    const entries = await Promise.all([redeem(buyer), redeem(other)])
    expect(entries.map((r) => r.status).sort()).toEqual([200, 400])
    if (entries[0]?.status !== 200) {
      const replacement = randomUUID().replaceAll('-', '').toUpperCase()
      await db.insert(inviteCodes).values({ code: replacement, createdBy: admin.id })
      await json(buyer.request('/membership/redeem-invite', 'POST', { code: replacement }))
    }
    expect((await history(buyer)).items[0].subscription.autoRenew).toBe(false)
    await due(buyer)
    await service.processDue()
    expect(await snapshot(buyer)).toMatchObject({
      wallet: { balance: 110 },
      membership: { source: 'invite', isMember: true },
    })
    expect((await purchase(buyer)).status).toBe(409)
  })
})
