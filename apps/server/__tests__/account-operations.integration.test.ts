import { randomUUID } from 'node:crypto'
import { eq, inArray } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '../src/db'
import { entitlements, users, members, servers, economyAuditEvents } from '../src/db/schema'
import { businessFixture } from './fixtures/business'

describe.runIf(process.env.DATABASE_URL)(
  'Account controls and independent commercial review',
  () => {
    const { account, container } = businessFixture()
    type Person = Awaited<ReturnType<typeof account>>
    let buyer: Person, seller: Person, operator: Person, second: Person, peer: Person
    let shop: string
    async function json(request: Promise<Response>, status = 200) {
      const reply = await request
      const body = await reply.json()
      expect(reply.status, JSON.stringify(body).slice(0, 150)).toBe(status)
      return body
    }
    const path = (person: Person) => '/admin/accounts/' + person.id + '/economy'
    const read = (person: Person) => json(operator.request(path(person)))
    const change = (
      status: string,
      previous: { version: string; economyStatus: string } = {
        version: 'initial',
        economyStatus: 'normal',
      },
    ) => ({
      expectedVersion: previous.version,
      expectedStatus: previous.economyStatus,
      status,
      reason: 'Operator review',
      idempotencyKey: randomUUID(),
    })
    const write = (person: Person, body: unknown, agent = operator) =>
      agent.request(path(person), 'POST', body)
    const balance = async (person: Person) => (await json(person.request('/wallet'))).balance
    const publish = async () => {
      const item = await json(
        seller.request('/shops/' + shop + '/products', 'POST', {
          name: 'Recurring rights',
          slug: randomUUID(),
          type: 'entitlement',
          basePrice: 120,
          status: 'active',
          billingMode: 'subscription',
          entitlementConfig: {
            resourceType: 'template',
            resourceId: randomUUID(),
            capability: 'use',
            durationSeconds: 2592000,
            renewalPeriodSeconds: 2592000,
          },
          idempotencyKey: randomUUID(),
        }),
        201,
      )
      return () =>
        buyer.request('/shops/' + shop + '/products/' + item.id + '/purchase', 'POST', {
          expectedAmount: 120,
          idempotencyKey: randomUUID(),
          autoRenew: true,
        })
    }
    beforeAll(async () => {
      vi.stubEnv('SHADOWOB_COMMERCE_SETTLEMENT_DELAY_DAYS', '0')
      ;[buyer, seller, operator, second, peer] = await Promise.all([
        account(),
        account(),
        account(),
        account(),
        account(),
      ])
      await db
        .update(users)
        .set({ isAdmin: true })
        .where(inArray(users.id, [operator.id, second.id]))
      shop = (await json(seller.request('/me/shop'))).id
      await container
        .resolve('ledgerService')
        .credit({ userId: buyer.id, amount: 5000, type: 'topup' })
    })
    afterAll(async () => {
      vi.unstubAllEnvs()
      if (buyer && seller && operator && second && peer)
        await db
          .delete(users)
          .where(inArray(users.id, [buyer.id, seller.id, operator.id, second.id, peer.id]))
    })

    it('minimizes directory fields and rejects privilege escalation and protected targets', async () => {
      const query = '/admin/accounts?accountType=user&q=' + buyer.id
      const result = await json(operator.request(query))
      expect(result.items).toHaveLength(1)
      expect(result.items[0]).toMatchObject({ userId: buyer.id, economyStatus: 'normal' })
      expect(Object.keys(result.items[0]).sort()).toEqual([
        'createdAt',
        'displayName',
        'economyStatus',
        'isAdmin',
        'isBot',
        'suspendedAt',
        'updatedAt',
        'userId',
        'username',
      ])
      await json(buyer.request(query), 403)
      await json(seller.request(path(buyer)), 403)
      await json(write(peer, change('frozen'), buyer), 403)
      await json(write(second, change('frozen')), 403)
      await json(write(operator, change('frozen')), 403)
      await json(write(peer, change('banned')), 400)
      await json(write(peer, { ...change('frozen'), isAdmin: true }), 400)
      await json(write(peer, change('normal')), 409)
      expect(await read(peer)).toMatchObject({ entries: [], version: 'initial' })
    })

    it('serializes concurrent reviews, returns the current state on retry and rejects stale versions after reopening', async () => {
      const a = change('frozen'),
        b = change('economy_restricted')
      const results = await Promise.all([write(peer, a), write(peer, b, second)])
      expect(results.map((r) => r.status).sort()).toEqual([200, 409])
      const [winner, cmd] = results[0]!.ok ? ([operator, a] as const) : ([second, b] as const)
      const held = await read(peer)
      expect(held.entries).toHaveLength(1)
      expect(held.entries[0]).toMatchObject({
        operatorId: winner.id,
        previous: 'normal',
        status: cmd.status,
        reason: cmd.reason,
        id: held.version,
      })
      await json(write(peer, { ...cmd, reason: 'Another reason' }, winner), 409)
      const reopened = await json(write(peer, change('normal', held)))
      expect(reopened.entries).toHaveLength(2)
      expect(await json(write(peer, cmd, winner))).toEqual(reopened)
      await json(write(peer, change('frozen')), 409)
      const previous = await json(operator.request(path(peer) + '?limit=1&offset=1'))
      expect(previous).toEqual({ ...reopened, entries: held.entries })
    })

    it('keeps the audit and change atomic on failure', async () => {
      const before = await read(peer)
      const command = change('frozen', before)
      const audit = vi
        .spyOn(container.resolve('economyAuditService'), 'record')
        .mockRejectedValueOnce(new Error('test rollback'))
      try {
        await json(write(peer, command), 500)
      } finally {
        audit.mockRestore()
      }
      expect(await read(peer)).toEqual(before)
      const held = await json(write(peer, command))
      expect(held.economyStatus).toBe('frozen')
      await json(write(peer, change('normal', held)))
    })

    it('prevents new purchases, automatic renewals and seller withdrawals while allowing independent refunds', async () => {
      const first = await json((await publish())(), 201)
      const secondOrder = await json((await publish())(), 201)
      const pending = await publish()
      const before = await balance(buyer)
      const held = await json(write(buyer, change('frozen')))
      await json(pending(), 403)
      expect(await balance(buyer)).toBe(before)
      const past = new Date(Date.now() - 2000)
      const [due] = await db
        .update(entitlements)
        .set({ expiresAt: past, nextRenewalAt: past })
        .where(eq(entitlements.id, first.entitlement.id))
        .returning()
      expect(await container.resolve('entitlementRenewalService').renew(due!)).toEqual({
        success: false,
        error: 'ECONOMY_USER_RESTRICTED',
      })
      expect(await balance(buyer)).toBe(before)
      const submission = await json(
        seller.request('/entitlements/' + secondOrder.entitlement.id + '/refund-requests', 'POST', {
          reason: 'Retiring an edition',
          evidence: { ticket: 'some private details' },
        }),
        201,
      )
      const queue = '/admin/commerce/reviews'
      const detail = queue + '/' + submission.id
      await json(seller.request(detail), 403)
      const query = '&userId=' + buyer.id + '&shopId=' + shop
      const pendingCases = await json(operator.request(queue + '?status=pending' + query))
      expect(pendingCases.items).toHaveLength(1)
      expect(pendingCases.items[0]).toMatchObject({
        id: submission.id,
        orderId: secondOrder.order.id,
        sellerId: seller.id,
        buyerId: buyer.id,
        amount: 120,
      })
      expect(pendingCases.items[0]).not.toHaveProperty('evidence')
      expect(await json(operator.request(detail))).toMatchObject({
        evidence: { ticket: 'some private details' },
      })
      const decide = (user: Person) =>
        user.request('/entitlement-review/' + submission.id + '/decision', 'POST', {
          approved: true,
          refundAmount: 120,
          note: 'Verified outage',
        })
      await db
        .update(users)
        .set({ isAdmin: true })
        .where(inArray(users.id, [seller.id, buyer.id]))
      try {
        await json(decide(seller), 403)
        await json(decide(buyer), 403)
      } finally {
        await db
          .update(users)
          .set({ isAdmin: false })
          .where(inArray(users.id, [seller.id, buyer.id]))
      }
      const sellerHold = await json(write(seller, change('economy_restricted')))
      await json(seller.request('/economy/settlements/settle', 'POST', {}), 403)
      await expect(
        container.resolve('settlementService').settleAvailableForUser(seller.id),
      ).rejects.toMatchObject({ code: 'ECONOMY_USER_RESTRICTED' })
      await json(decide(operator))
      expect(await balance(buyer)).toBe(before + 120)
      expect((await json(operator.request(queue + '?status=pending' + query))).items).toHaveLength(
        0,
      )
      expect((await json(operator.request(queue + '?status=closed' + query))).items[0].status).toBe(
        'entitlement_revoked',
      )
      expect((await json(operator.request(detail))).note).toBe('Verified outage')
      await json(write(buyer, change('normal', held)))
      await json(write(seller, change('normal', sellerHold)))
      await json(seller.request('/economy/settlements/settle', 'POST', {}))
      await json(pending(), 201)
    })

    it('excludes the actual beneficiary even if a team delegate submitted the claim', async () => {
      const [team] = await db
        .insert(servers)
        .values({ name: 'Delegate', ownerId: operator.id, inviteCode: randomUUID().slice(0, 8) })
        .returning()
      try {
        await db.insert(members).values({ serverId: team!.id, userId: seller.id, role: 'admin' })
        const store = await json(seller.request('/servers/' + team!.id + '/shop'))
        const catalog = '/shops/' + store.id + '/products'
        const item = await json(
          seller.request(catalog, 'POST', {
            name: 'Team rights',
            slug: randomUUID(),
            type: 'entitlement',
            status: 'active',
            basePrice: 50,
            entitlementConfig: {
              resourceType: 'template',
              resourceId: randomUUID(),
              capability: 'use',
            },
            idempotencyKey: randomUUID(),
          }),
          201,
        )
        const deal = await json(
          buyer.request(catalog + '/' + item.id + '/purchase', 'POST', {
            expectedAmount: 50,
            idempotencyKey: randomUUID(),
          }),
          201,
        )
        const record = await json(
          seller.request('/entitlements/' + deal.entitlement.id + '/refund-requests', 'POST', {
            reason: 'Service disruption',
          }),
          201,
        )
        const review = '/entitlement-review/' + record.id + '/decision'
        const body = { approved: false }
        expect(await json(operator.request(review, 'POST', body), 403)).toMatchObject({
          code: 'INDEPENDENT_REVIEW_REQUIRED',
        })
        expect(await json(second.request(review, 'POST', body))).toMatchObject({
          status: 'rejected',
        })
      } finally {
        await db.delete(servers).where(eq(servers.id, team!.id))
      }
    })

    it('orders revisions consistently even across a backwards wall clock step', async () => {
      const known = await read(peer)
      await db
        .update(economyAuditEvents)
        .set({ createdAt: new Date(Date.now() + 3600000) })
        .where(eq(economyAuditEvents.id, known.version))
      const next = await json(write(peer, change('economy_restricted', known)))
      expect(next.version).not.toBe(known.version)
      expect(next.entries[0].id).toBe(next.version)
      await json(write(peer, change('normal', next)))
    })
  },
)
