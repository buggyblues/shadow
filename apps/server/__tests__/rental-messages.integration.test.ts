import { randomUUID } from 'node:crypto'
import { eq, inArray } from 'drizzle-orm'
import { Hono } from 'hono'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '../src/db'
import {
  agentListings,
  agents,
  economyAuditEvents,
  rentalClaimReviews,
  rentalContracts,
  rentalMessageHolds,
  rentalUsageRecords,
  rentalViolations,
  users,
  wallets,
  walletTransactions,
} from '../src/db/schema'
import { createCredentialMiddleware } from '../src/middleware/auth.middleware'
import { createRentalHandler } from '../src/modules/agents/routes/rental.handler'
import { businessFixture } from './fixtures/business'
import { messageBucket } from './fixtures/message-bucket'

describe.runIf(process.env.DATABASE_URL)('Rental messages and wallet reservations', () => {
  const { account, container } = businessFixture()
  type User = Awaited<ReturnType<typeof account>>
  let tenant: User, owner: User, operator: User
  const participants: string[] = []
  const ids: string[] = []
  const read = async (reply: Promise<Response>, code = 200) => {
    const response = await reply
    const value = await response.json()
    expect(response.status, value.code).toBe(code)
    return value
  }
  const service = container.resolve('rentalService')
  const contracts = container.resolve('rentalContractDao')
  const ledger = container.resolve('walletService')
  const audit = () => read(operator.request('/admin/wallet/audit?userId=' + tenant.id))
  const offer = async (deposit = 0, pricing: { baseDailyRate?: number } = {}) => {
    const dao = container.resolve('agentDao')
    const bot = await dao.createBotUser({
      username: 'bt' + randomUUID().slice(0, 12),
      displayName: 'Temporary bot',
    })
    participants.push(bot!.id)
    const agent = await dao.create({
      status: 'running',
      userId: bot!.id,
      kernelType: 'docker',
      config: { botMode: 'shareable' },
      ownerId: owner.id,
    })
    const [listing] = await db
      .insert(agentListings)
      .values({
        title: 'Rent',
        ownerId: owner.id,
        botId: agent!.id,
        listingStatus: 'active',
        messageFee: 10,
        depositAmount: deposit,
        ...pricing,
      })
      .returning()
    return { listing: listing!, agent: agent!, bot: bot! }
  }
  const create = async (initial: number, deposit = 0, pricing?: Parameters<typeof offer>[1]) => {
    const { listing, agent, bot } = await offer(deposit, pricing)
    if (initial)
      await container
        .resolve('ledgerService')
        .credit({ userId: tenant.id, amount: initial, type: 'topup', note: 'Test funds' })
    const contract = await service.signContract(tenant.id, {
      listingId: listing.id,
      quoteId: (await service.quote(tenant.id, listing.id, 24)).quoteId,
      idempotencyKey: randomUUID(),
      durationHours: 24,
      agreedToTerms: true,
    })
    ids.push(contract.id)
    const channel = await read(tenant.request('/channels/dm', 'POST', { userId: bot!.id }), 201)
    const path = '/channels/' + channel.id + '/messages'
    const send = (clientId = randomUUID()) =>
      tenant.request(path, 'POST', { clientId, content: 'quoted request' })
    return { agent: agent!, bot: bot!, contract, path, send, channel }
  }
  beforeAll(async () => {
    ;[tenant, owner, operator] = await Promise.all([account(), account(), account()])
    participants.push(tenant.id, owner.id, operator.id)
    await db.update(users).set({ isAdmin: true }).where(eq(users.id, operator.id))
  })
  afterAll(async () => {
    if (operator)
      await db.delete(rentalClaimReviews).where(eq(rentalClaimReviews.reviewerId, operator.id))
    if (ids.length)
      await db.delete(rentalMessageHolds).where(inArray(rentalMessageHolds.contractId, ids))
    if (participants.length) {
      await db.delete(wallets).where(inArray(wallets.userId, participants))
      await db.delete(users).where(inArray(users.id, participants))
    }
  })

  it('keeps publishing, repricing and archiving on one owner resource', async () => {
    const { agent } = await offer()
    const url = '/rentals/listings'
    const create = {
      title: 'Rental ' + randomUUID(),
      messageFee: 3,
      baseDailyRate: 19,
      botId: agent.id,
      deviceInfo: { model: 'owner only' },
      tags: ['tools'],
    }
    await read(owner.request(url, 'POST', { ...create, hourlyRate: 100 }), 400)
    await read(
      owner.request(url, 'POST', { ...create, botId: undefined, listingStatus: 'active' }),
      400,
    )
    await read(tenant.request(url, 'POST', create), 403)
    const row = await read(owner.request(url, 'POST', create), 201)
    expect(row).toMatchObject({ ...create, listingStatus: 'draft', isRented: false })
    const path = url + '/' + row.id
    await read(tenant.request(path), 404)
    await read(tenant.request(path, 'PUT', { listingStatus: 'active' }), 403)
    await read(owner.request(path, 'PUT', { listingStatus: 'active', isListed: true }), 400)
    const window = {
      availableFrom: new Date(Date.now() - 60_000).toISOString(),
      availableUntil: new Date(Date.now() + 86_400_000).toISOString(),
    }
    await read(owner.request(path, 'PUT', { ...window, listingStatus: 'active' }))
    await read(owner.request(path, 'PUT', { botId: null }), 400)
    const paused = await read(owner.request(path, 'PUT', { listingStatus: 'paused' }))
    expect(paused).toMatchObject({ ...create, ...window, listingStatus: 'paused' })
    await read(tenant.request(path), 404)
    const unbound = await read(
      owner.request(path, 'PUT', { botId: null, availableFrom: null, availableUntil: null }),
    )
    expect(unbound).toMatchObject({
      ...create,
      botId: null,
      availableFrom: null,
      availableUntil: null,
    })
    await read(owner.request(path, 'PUT', { listingStatus: 'active' }), 400)
    await read(owner.request(path, 'PUT', { botId: agent.id }))
    await read(owner.request(path, 'PUT', { pricingVersion: 1, messageFee: 0 }), 400)
    await read(owner.request(path, 'PUT', { hourlyRate: 10 }), 400)
    const published = await read(
      owner.request(path, 'PUT', { listingStatus: 'active', messageFee: 0, baseDailyRate: 25 }),
    )
    expect(published).toMatchObject({
      listingStatus: 'active',
      baseDailyRate: 25,
      messageFee: 0,
    })
    const page = await read(owner.request('/rentals/my-listings?limit=1'))
    expect(page.items).toEqual([published])
    expect(page.nextOffset).toBe(1)
    const detail = await read(tenant.request(path))
    expect(detail).toMatchObject({ id: row.id, baseDailyRate: 25, messageFee: 0 })
    expect(JSON.stringify(detail)).not.toMatch(
      /deviceInfo|isListed|hourlyRate|pricePerHour|pricingVersion/,
    )
    expect(
      (await read(tenant.request(url + '?tags=tools&minPrice=25&maxPrice=25'))).items,
    ).toContainEqual(detail)
    await read(tenant.request(path, 'DELETE'), 403)
    await db
      .update(agentListings)
      .set({ listingStatus: 'closed' })
      .where(eq(agentListings.id, row.id))
    await read(owner.request(path, 'PUT', { listingStatus: 'active' }), 409)
    await read(owner.request(path, 'PUT', { messageFee: 0, baseDailyRate: 0 }), 409)
    await read(owner.request(path, 'DELETE'))
    await read(tenant.request(path), 404)
  })

  it('reserves only successful unique sends and bills the final batch once before refunding a deposit', async () => {
    const { agent, bot, contract, path, send } = await create(30, 9)
    const key = randomUUID()
    const accepted = await Promise.all(Array.from({ length: 6 }, () => read(send(key), 201)))
    expect(new Set(accepted.map((row) => row.id)).size).toBe(1)
    expect(await audit()).toMatchObject({
      balance: 21,
      available: 10,
      rentalHolds: 11,
      frozenAmount: 11,
      unattributedHolds: 0,
      balanceDifference: 0,
    })
    await read(send(), 201)
    expect(await audit()).toMatchObject({ available: 0, rentalHolds: 21, frozenAmount: 21 })
    expect(await read(send(), 402)).toEqual({ code: 'WALLET_INSUFFICIENT_BALANCE' })
    expect((await read(tenant.request(path))).messages).toHaveLength(2)
    expect(await contracts.findById(contract.id)).toMatchObject({
      messageCount: 2,
      lastBilledMessageCount: 0,
    })
    await db
      .update(rentalContracts)
      .set({ expiresAt: new Date(Date.now() - 2000) })
      .where(eq(rentalContracts.id, contract.id))
    expect((await service.botChatAccess(agent, tenant.id)).canChat).toBe(false)
    expect(await service.getActiveTenantBots(tenant.id)).toEqual([])
    await read(tenant.request('/channels/dm', 'POST', { userId: bot.id }), 403)
    expect(await read(send(), 403)).toEqual({ code: 'RENTAL_ACCESS_REQUIRED' })
    expect((await read(send(key), 201)).id).toBe(accepted[0].id)
    const outcomes = await Promise.all([
      service.terminateExpiredContracts(),
      service.terminateExpiredContracts(),
    ])
    for (const batch of outcomes)
      expect(batch.some((item) => item.contractId === contract.id && !item.success)).toBe(false)
    expect(await contracts.findById(contract.id)).toMatchObject({
      messageCount: 2,
      lastBilledMessageCount: 2,
      status: 'completed',
      totalCost: 21,
    })
    const list = await db
      .select()
      .from(rentalUsageRecords)
      .where(eq(rentalUsageRecords.contractId, contract.id))
    expect(list).toMatchObject([
      { usageMessageCount: 2, messageCost: 20, platformFee: 1, totalCost: 21 },
    ])
    expect(await audit()).toMatchObject({
      balance: 9,
      available: 9,
      rentalHolds: 0,
      frozenAmount: 0,
      balanceDifference: 0,
    })
    expect((await ledger.getWallet(owner.id)).balance).toBe(20)
  })

  it.runIf(process.env.SHADOW_TEST_OBJECT_STORE === '1')(
    'rolls back a rejected attachment and captures one hold on concurrent billing and closure',
    async () => {
      const removeBucket = await messageBucket()
      vi.stubEnv('SHADOW_WORKSPACE_QUOTA_BYTES', '1')
      try {
        const { contract, path, send } = await create(100)
        const key = randomUUID()
        const form = new FormData()
        form.set('file', new File(['ab'], 'too-large.txt'))
        form.set('message', JSON.stringify({ clientId: key }))
        const before = await audit()
        await read(tenant.request(path + '/attachments', 'POST', form), 413)
        expect(await audit()).toEqual(before)
        expect((await contracts.findById(contract.id))?.messageCount).toBe(0)
        await read(send(key), 201)
        expect(await audit()).toMatchObject({ rentalHolds: 11 })
        await Promise.all([
          service.terminateContract(contract.id, tenant.id),
          service.billActiveContracts(),
        ])
        expect(await audit()).toMatchObject({
          rentalHolds: 0,
          balance: before.balance - 11,
          unattributedHolds: 0,
          balanceDifference: 0,
        })
        expect(await contracts.findById(contract.id)).toMatchObject({
          messageCount: 1,
          lastBilledMessageCount: 1,
          status: 'completed',
          totalCost: 11,
        })
      } finally {
        vi.unstubAllEnvs()
        await removeBucket()
      }
    },
  )
  it('requires a disinterested reviewer and keeps an unpaid owner-use claim retryable through manual closure', async () => {
    const amount = 1000
    const { contract, send } = await create(amount + 50, amount)
    const before = await audit()
    const balance = async () => (await ledger.getWallet(owner.id)).balance
    const ownerBefore = await balance()
    const fileReport = {
      violationType: 'owner_self_use',
      description: 'Test case for operator review',
      idempotencyKey: randomUUID(),
    }
    const reportPath = '/rentals/contracts/' + contract.id + '/report'
    const submit = () => read(tenant.request(reportPath, 'POST', fileReport), 201)
    const claim = await submit()
    expect((await submit()).id).toBe(claim.id)
    await read(tenant.request(reportPath, 'POST', { ...fileReport, description: 'different' }), 409)
    await read(operator.request(reportPath, 'POST', fileReport), 404)
    expect((await read(owner.request('/rentals/contracts/' + contract.id))).reports).toContainEqual(
      claim,
    )
    expect(claim).toMatchObject({
      isPenaltyPaid: false,
      penaltyAmount: amount,
      reporterId: tenant.id,
      resolvedAt: null,
    })
    expect(await balance()).toBe(ownerBefore)
    expect(await audit()).toEqual(before)
    await read(send(), 403)
    const queue = '/admin/rentals/claims'
    const pending = await read(operator.request(queue))
    expect(pending.items).toContainEqual(
      expect.objectContaining({ id: claim.id, contractStatus: 'disputed', penaltyAmount: amount }),
    )
    const input = {
      expectedAmount: amount,
      idempotencyKey: randomUUID(),
      decision: 'confirmed',
      reason: 'Evidence verified separately',
    }
    const review = (as = operator, body = input) =>
      as.request(queue + '/' + claim.id + '/review', 'POST', body)
    await read(review(owner), 403)
    await db
      .update(users)
      .set({ isAdmin: true })
      .where(inArray(users.id, [tenant.id, owner.id]))
    try {
      for (const party of [owner, tenant])
        expect(await read(review(party), 403)).toEqual({ code: 'INDEPENDENT_REVIEW_REQUIRED' })
    } finally {
      await db
        .update(users)
        .set({ isAdmin: false })
        .where(inArray(users.id, [tenant.id, owner.id]))
    }
    await read(review(operator, { ...input, expectedAmount: 1 }), 409)
    await read(review(), 402)
    expect(await contracts.findById(contract.id)).toMatchObject({ status: 'disputed' })
    expect(await audit()).toEqual(before)
    expect(
      await db.select().from(rentalClaimReviews).where(eq(rentalClaimReviews.claimId, claim.id)),
    ).toHaveLength(0)
    await service.terminateContract(contract.id, tenant.id)
    const closed = await audit()
    expect(closed.balance).toBe(before.balance + amount)
    await service.deleteListing(contract.listingId, owner.id)
    expect((await contracts.findById(contract.id))?.status).toBe('completed')
    await container
      .resolve('ledgerService')
      .credit({ userId: owner.id, amount: amount, type: 'topup', note: 'Test owner credit' })
    const results = await Promise.all(Array.from({ length: 6 }, () => read(review())))
    for (const item of results)
      expect(item).toMatchObject({
        decision: 'confirmed',
        paidAmount: amount,
        reviewerId: operator.id,
      })
    await read(review(operator, { ...input, idempotencyKey: randomUUID() }), 409)
    await read(review(operator, { ...input, decision: 'dismissed', expectedAmount: 0 }), 409)
    expect(await balance()).toBe(ownerBefore)
    expect(await audit()).toMatchObject({ balance: closed.balance + amount, balanceDifference: 0 })
    const entries = await db
      .select()
      .from(walletTransactions)
      .where(eq(walletTransactions.referenceId, claim.id))
    expect(entries.map((r) => r.amount).sort((a, b) => a - b)).toEqual([-amount, amount])
    expect(
      await db.select().from(economyAuditEvents).where(eq(economyAuditEvents.resourceId, claim.id)),
    ).toHaveLength(1)
    const resolved = await read(operator.request(queue + '?view=resolved'))
    expect(resolved.items).toContainEqual(
      expect.objectContaining({ id: claim.id, isPenaltyPaid: true, review: results[0] }),
    )
  })

  it('returns only the deposit on dismissal, without disbursing a penalty', async () => {
    const { contract } = await create(100, 70)
    const before = await audit()
    const claim = await service.reportViolation(contract.id, tenant.id, {
      violationType: 'owner_self_use',
      description: 'Insufficient evidence',
    })
    const result = await read(
      operator.request('/admin/rentals/claims/' + claim.id + '/review', 'POST', {
        decision: 'dismissed',
        expectedAmount: 0,
        reason: 'Insufficient evidence',
        idempotencyKey: randomUUID(),
      }),
    )
    expect(result.paidAmount).toBe(0)
    expect((await audit()).balance).toBe(before.balance + 70)
    expect(await contracts.findById(contract.id)).toMatchObject({ status: 'completed' })
    expect(
      await db.select().from(rentalViolations).where(eq(rentalViolations.id, claim.id)),
    ).toMatchObject([{ isPenaltyPaid: false, resolvedAt: expect.any(Date) }])
  })

  it('binds sign-off to the tenant, Bot, duration and exact terms and replays the same contract', async () => {
    const { listing, bot, agent } = await offer(15)
    await container
      .resolve('ledgerService')
      .credit({ userId: tenant.id, amount: 150, type: 'topup', note: 'Test funds' })
    await service.updateListing(listing.id, owner.id, {
      baseDailyRate: 30,
      guidelines: 'Initial terms',
    })
    const rentals = () => read(tenant.request('/discover/feed?type=rentals&limit=50'))
    const market = () => read(tenant.request('/discover/business?q=Rent&limit=24'))
    const publicList = await rentals()
    expect(publicList.items).toContainEqual(
      expect.objectContaining({ id: listing.id, type: 'rental' }),
    )
    expect((await market()).bots).toContainEqual(
      expect.objectContaining({ id: listing.id, bot: expect.objectContaining({ id: bot.id }) }),
    )
    expect(JSON.stringify(publicList)).not.toMatch(
      /contractNo|tenant|owner|heartbeat|deviceInfo|guidelines/i,
    )
    const list = '/rentals/listings'
    const contractPath = '/rentals/contracts'
    const getQuote = (user = tenant, hours = 48) =>
      user.request(list + '/' + listing.id + '/quote?durationHours=' + hours)
    const summary = await read(tenant.request(list + '?keyword=Rent'))
    expect(summary.items).toContainEqual(
      expect.objectContaining({ id: listing.id, botId: agent.id, depositAmount: 15 }),
    )
    expect(JSON.stringify(summary)).not.toMatch(/deviceInfo|lastToken|config|containerId/)
    expect((await read(owner.request(list))).items.map((x: { id: string }) => x.id)).not.toContain(
      listing.id,
    )
    await read(getQuote(owner), 400)
    await read(getQuote(tenant, 0), 400)
    const first = await read(getQuote())
    expect(first).toMatchObject({
      durationHours: 48,
      dueNow: 47,
      firstDayFee: 2,
      ownerTerms: 'Initial terms',
      offer: { baseDailyRate: 30 },
    })
    const before = await audit()
    const body = {
      listingId: listing.id,
      durationHours: 48,
      quoteId: first.quoteId,
      agreedToTerms: true,
      idempotencyKey: randomUUID(),
    }
    const sign = (data = body, as = tenant) => as.request(contractPath, 'POST', data)
    await read(sign({ ...body, agreedToTerms: false }), 400)
    await read(sign({ ...body, durationHours: 24 }), 409)
    await read(sign(body, operator), 409)
    await db.update(users).set({ suspendedAt: new Date() }).where(eq(users.id, owner.id))
    try {
      expect(JSON.stringify(await rentals())).not.toContain(listing.id)
      expect((await read(sign(), 403)).code).toBe('ECONOMY_USER_RESTRICTED')
      expect(await audit()).toEqual(before)
    } finally {
      await db.update(users).set({ suspendedAt: null }).where(eq(users.id, owner.id))
    }
    await service.updateListing(listing.id, owner.id, { messageFee: 18, guidelines: 'New terms' })
    expect((await read(sign(), 409)).code).toBe('RENTAL_QUOTE_CHANGED')
    expect(await audit()).toEqual(before)
    body.quoteId = (await read(getQuote())).quoteId
    await service.getListingDetail(listing.id)
    const responses = await Promise.all(Array.from({ length: 6 }, () => read(sign(), 201)))
    const firstContract = responses[0]
    ids.push(firstContract.id)
    const hidden = JSON.stringify([await rentals(), await market()])
    expect(hidden).not.toContain(listing.id)
    expect(hidden).not.toContain(firstContract.id)
    expect(hidden).not.toContain(tenant.id)
    for (const row of responses) expect(row).toEqual(firstContract)
    expect(firstContract).toMatchObject({
      tenantId: tenant.id,
      botId: agent.id,
      botUserId: bot.id,
      ownerTerms: 'New terms',
      effective: true,
      totalCost: 32,
      messageFee: 18,
    })
    expect(firstContract).not.toHaveProperty('listingSnapshot')
    expect((await audit()).balance).toBe(before.balance - 47)
    await read(getQuote(), 404)
    await read(sign({ ...body, durationHours: 49 }), 409)
    await expect(
      service.updateListing(listing.id, owner.id, { messageFee: 40 }),
    ).rejects.toMatchObject({ status: 409 })
    const path = contractPath + '/' + firstContract.id
    await read(operator.request(path), 404)
    expect((await read(owner.request(path))).contract).toEqual(firstContract)
    expect((await read(tenant.request(contractPath + '?role=tenant&limit=1'))).items).toEqual([
      firstContract,
    ])
    expect((await read(owner.request(contractPath + '?role=owner&limit=1'))).items).toEqual([
      firstContract,
    ])
    const finish = { idempotencyKey: randomUUID(), reason: 'Test closure' }
    await read(operator.request(path + '/terminate', 'POST', finish), 404)
    const ended = await Promise.all(
      Array.from({ length: 5 }, () => read(tenant.request(path + '/terminate', 'POST', finish))),
    )
    for (const result of ended)
      expect(result).toMatchObject({ id: firstContract.id, status: 'completed', effective: false })
    expect((await audit()).balance).toBe(before.balance - 32)
    expect((await read(sign(), 201)).status).toBe('completed')
    await read(
      owner.request(list + '/' + listing.id, 'PUT', {
        title: 'New edition',
        guidelines: 'New product',
      }),
    )
    await read(owner.request(list + '/' + listing.id, 'DELETE'))
    expect((await read(tenant.request(path))).contract).toMatchObject({
      ownerTerms: 'New terms',
      title: listing.title,
      botUserId: bot.id,
      messageFee: 18,
      status: 'completed',
    })
    await read(tenant.request(path + '/terminate', 'POST', { ...finish, reason: 'Other' }), 409)
  })

  it('makes owner-issued agent credentials non-billable and requires tenant sign-off on token charges', async () => {
    const { contract, agent } = await create(100)
    const app = new Hono()
    app.use('*', createCredentialMiddleware(container))
    app.onError((error, c) =>
      c.json(
        { code: (error as { code?: string }).code },
        ((error as { status?: number }).status || 500) as 400,
      ),
    )
    app.route('/api/marketplace', createRentalHandler(container))
    const { token } = await container.resolve('botService').generateToken(agent.id, owner.id)
    const report = {
      usageEventId: randomUUID(),
      startedAt: new Date().toISOString(),
      durationMinutes: 200,
      tokensConsumed: 1001,
    }
    const submit = async (data = report) =>
      app.request('/api/marketplace/contracts/' + contract.id + '/usage', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(data),
      })
    const before = await audit()
    const ownerBalance = (await ledger.getWallet(owner.id)).balance
    const pending = await read(submit(), 201)
    expect(pending).toMatchObject({
      billingStatus: 'pending',
      tokensConsumed: 1001,
      totalCost: 0,
      tokenCost: 0,
      platformFee: 0,
    })
    expect(await read(submit(), 201)).toEqual(pending)
    await read(submit({ ...report, tokensConsumed: 99 }), 409)
    const list = '/rentals/contracts/' + contract.id + '/usage'
    await read(operator.request(list), 404)
    const first = await read(tenant.request(list))
    expect(first.items).toMatchObject([
      {
        id: pending.id,
        billingStatus: 'pending',
        pendingAmount: 3,
        pendingTokenCost: 2,
        pendingPlatformFee: 1,
      },
    ])
    const command = { idempotencyKey: randomUUID(), decision: 'approved', expectedAmount: 3 }
    const approve = (as = tenant, body = command, id = pending.id) =>
      as.request(list + '/' + id + '/review', 'POST', body)
    await read(approve(operator), 404)
    await read(approve(owner), 404)
    await read(approve(tenant, { ...command, expectedAmount: 2 }), 409)
    expect(await audit()).toEqual(before)
    expect((await ledger.getWallet(owner.id)).balance).toBe(ownerBalance)
    const accepted = await Promise.all(Array.from({ length: 7 }, () => read(approve())))
    for (const entry of accepted)
      expect(entry).toMatchObject({
        billingStatus: 'approved',
        totalCost: 3,
        tokenCost: 2,
        platformFee: 1,
        pendingAmount: 0,
      })
    expect((await audit()).balance).toBe(before.balance - 3)
    expect((await ledger.getWallet(owner.id)).balance).toBe(ownerBalance + 2)
    expect((await contracts.findById(contract.id))?.totalCost).toBe(3)
    await read(approve(tenant, { ...command, idempotencyKey: randomUUID() }), 409)
    const declined = await read(submit({ ...report, usageEventId: randomUUID() }), 201)
    expect(
      await read(
        approve(
          tenant,
          { decision: 'declined', expectedAmount: 0, idempotencyKey: randomUUID() },
          declined.id,
        ),
      ),
    ).toMatchObject({ billingStatus: 'declined', totalCost: 0, pendingAmount: 0 })
    await read(approve(tenant, { ...command, idempotencyKey: randomUUID() }, declined.id), 409)
    const late = await read(submit({ ...report, usageEventId: randomUUID() }), 201)
    await service.terminateContract(contract.id, tenant.id)
    await read(approve(tenant, { ...command, idempotencyKey: randomUUID() }, late.id), 409)
    expect((await read(approve())).billingStatus).toBe('approved')
    expect((await audit()).balance).toBe(before.balance - 3)
    expect(
      await db
        .select()
        .from(walletTransactions)
        .where(eq(walletTransactions.referenceId, pending.id)),
    ).toHaveLength(2)
  })
  it('honors included token pricing and prevents inactive or stale listings from taking deposits', async () => {
    const { listing, agent, bot } = await offer(25)
    await service.updateListing(listing.id, owner.id, { tokenFeePassthrough: false })
    const input = {
      listingId: listing.id,
      agreedToTerms: true as const,
      durationHours: 1,
      quoteId: (await service.quote(tenant.id, listing.id, 1)).quoteId,
      idempotencyKey: randomUUID(),
    }
    const before = await audit()
    await db
      .update(users)
      .set({ economyStatus: 'economy_restricted' })
      .where(eq(users.id, owner.id))
    try {
      await expect(service.signContract(tenant.id, input)).rejects.toMatchObject({
        code: 'ECONOMY_USER_RESTRICTED',
      })
      await read(tenant.request('/rentals/listings/' + listing.id + '/quote?durationHours=24'), 404)
      expect(await audit()).toEqual(before)
    } finally {
      await db.update(users).set({ economyStatus: 'normal' }).where(eq(users.id, owner.id))
    }
    const contract = await service.signContract(tenant.id, input)
    ids.push(contract.id)
    const evidence = await service.recordUsage(
      contract.id,
      { durationMinutes: 1, tokensConsumed: 20000, startedAt: new Date().toISOString() },
      {
        kind: 'bot',
        userId: bot.id,
        botId: agent.id,
        ownerId: owner.id,
        scopes: ['rental:usage:write'],
      },
    )
    expect(evidence).toMatchObject({ billingStatus: 'included', totalCost: 0 })
    await read(
      tenant.request(
        '/rentals/contracts/' + contract.id + '/usage/' + evidence.id + '/review',
        'POST',
        { expectedAmount: 21, decision: 'approved', idempotencyKey: randomUUID() },
      ),
      409,
    )
    await service.terminateContract(contract.id, owner.id)
    expect((await audit()).balance).toBe(before.balance)
  })

  it('leaves other authorized tenants in a shared server and removes only the last tenant-only membership', async () => {
    const { agent, bot, contract } = await create(0)
    const second = await service.createListing(owner.id, {
      botId: agent.id,
      title: 'Team usage',
      baseDailyRate: 0,
      messageFee: 0,
      listingStatus: 'active',
    })
    const sign = async (id: string) =>
      service.signContract(id, {
        listingId: second.id,
        agreedToTerms: true,
        durationHours: 1,
        quoteId: (await service.quote(id, second.id, 1)).quoteId,
        idempotencyKey: randomUUID(),
      })
    await expect(sign(tenant.id)).rejects.toMatchObject({ code: 'RENTAL_ALREADY_ACTIVE' })
    const later = await sign(operator.id)
    ids.push(later.id)
    const servers = container.resolve('serverDao')
    const channels = container.resolve('channelDao')
    const membership = container.resolve('channelMemberDao')
    const server = await servers.create({ name: 'Lease sharing', ownerId: tenant.id })
    const id = server!.id
    try {
      for (const userId of [tenant.id, operator.id, bot.id]) await servers.addMember(id, userId)
      const channel = await channels.create({ name: 'Room', serverId: id })
      await membership.add(channel!.id, bot.id)
      await service.terminateContract(contract.id, owner.id)
      expect(await servers.getMember(id, bot.id)).toBeTruthy()
      expect(await membership.get(channel!.id, bot.id)).toBeTruthy()
      await service.terminateContract(later.id, operator.id)
      expect(await servers.getMember(id, bot.id)).toBeNull()
      expect(await membership.get(channel!.id, bot.id)).toBeNull()
      expect(await servers.getMember(id, operator.id)).toBeTruthy()
    } finally {
      await servers.delete(id)
    }
  })

  const setOnline = (id: string, seconds = 0) =>
    db
      .update(agents)
      .set({ status: 'running', lastHeartbeat: new Date(), totalOnlineSeconds: seconds })
      .where(eq(agents.id, id))
  const due = (id: string) =>
    db
      .update(rentalContracts)
      .set({ lastBilledDailyAt: new Date(Date.now() - 86_401_000) })
      .where(eq(rentalContracts.id, id))
  const bill = async (id: string) =>
    (await service.billActiveContracts()).find((row) => row.contractId === id)
  const terminate = (id: string) =>
    read(
      tenant.request('/rentals/contracts/' + id + '/terminate', 'POST', {
        idempotencyKey: randomUUID(),
      }),
    )
  it('checks both parties before new charges while settling only held messages and returning the deposit', async () => {
    const { contract, agent, send, path } = await create(300, 40, { baseDailyRate: 20 })
    await setOnline(agent.id)
    await read(send(), 201)
    await due(contract.id)
    const before = await audit()
    const seller = eq(users.id, owner.id)
    await db.update(users).set({ economyStatus: 'frozen' }).where(seller)
    try {
      expect(await read(send(), 403)).toEqual({ code: 'ECONOMY_USER_RESTRICTED' })
      const outcomes = await Promise.all([bill(contract.id), bill(contract.id)])
      expect(outcomes.map((row) => row?.billed).sort((a, b) => Number(a) - Number(b))).toEqual([
        0, 11,
      ])
      expect(await audit()).toMatchObject({
        balance: before.balance - 11,
        rentalHolds: 0,
        balanceDifference: 0,
      })
      expect((await read(tenant.request(path))).messages).toHaveLength(1)
      await db.update(users).set({ economyStatus: 'normal', suspendedAt: new Date() }).where(seller)
      await read(send(), 403)
    } finally {
      await db.update(users).set({ economyStatus: 'normal', suspendedAt: null }).where(seller)
    }
    expect(await bill(contract.id)).toMatchObject({ billed: 0, success: true })
    expect(await contracts.findById(contract.id)).toMatchObject({
      totalCost: 32,
      messageCount: 1,
      lastBilledMessageCount: 1,
    })
    await db
      .update(users)
      .set({ economyStatus: 'economy_restricted' })
      .where(eq(users.id, tenant.id))
    try {
      await read(send(), 403)
      await due(contract.id)
      await terminate(contract.id)
      expect(await audit()).toMatchObject({
        balance: before.balance - 11 + 40,
        balanceDifference: 0,
      })
    } finally {
      await db.update(users).set({ economyStatus: 'normal' }).where(eq(users.id, tenant.id))
    }
  })

  it('blocks new sends behind an unpaid daily charge and retries it exactly once', async () => {
    const { contract, agent, send } = await create(150, 0, { baseDailyRate: 100 })
    await setOnline(agent.id)
    await due(contract.id)
    const filter = eq(wallets.userId, tenant.id)
    const before = await audit()
    const key = randomUUID()
    await db.update(wallets).set({ balance: 20 }).where(filter)
    try {
      await read(send(key), 402)
      expect(await contracts.findById(contract.id)).toMatchObject({
        messageCount: 0,
        totalCost: 105,
      })
    } finally {
      await db.update(wallets).set({ balance: before.balance }).where(filter)
    }
    await container
      .resolve('ledgerService')
      .credit({ userId: tenant.id, amount: 130, type: 'topup', note: 'Retry' })
    const receipts = await Promise.all([read(send(key), 201), read(send(key), 201)])
    expect(receipts[1].id).toBe(receipts[0].id)
    expect(await contracts.findById(contract.id)).toMatchObject({ messageCount: 1, totalCost: 210 })
    await terminate(contract.id)
    expect(await contracts.findById(contract.id)).toMatchObject({ messageCount: 1, totalCost: 221 })
  })

  it('never bills online time, including time spent restricted', async () => {
    const { contract, agent, send } = await create(100)
    const seller = eq(users.id, owner.id)
    await db.update(users).set({ economyStatus: 'frozen' }).where(seller)
    try {
      await setOnline(agent.id, 300)
      await read(send(), 403)
      expect(await bill(contract.id)).toMatchObject({ success: true, billed: 0 })
    } finally {
      await db.update(users).set({ economyStatus: 'normal' }).where(seller)
    }
    await setOnline(agent.id, 360)
    expect(await bill(contract.id)).toMatchObject({ success: true, billed: 0 })
    expect(await contracts.findById(contract.id)).toMatchObject({ totalCost: 0 })
    await read(send(), 201)
    expect(await bill(contract.id)).toMatchObject({ success: true, billed: 11 })
    expect(await bill(contract.id)).toMatchObject({ success: true, billed: 0 })
    await terminate(contract.id)
  })

  it('keeps the original hold and counters on a mismatch even when closing, then retries once', async () => {
    const { contract, send } = await create(150, 10)
    await read(send(), 201)
    const before = await audit()
    const filter = eq(rentalContracts.id, contract.id)
    await db.update(rentalContracts).set({ messageCount: 2 }).where(filter)
    const key = randomUUID()
    const close = () =>
      tenant.request('/rentals/contracts/' + contract.id + '/terminate', 'POST', {
        idempotencyKey: key,
      })
    try {
      expect(await read(close(), 409)).toMatchObject({ code: 'RENTAL_HOLD_MISMATCH' })
      expect(await bill(contract.id)).toMatchObject({ success: false })
      expect(await audit()).toEqual(before)
      expect(await contracts.findById(contract.id)).toMatchObject({
        status: 'active',
        totalCost: 0,
        lastBilledMessageCount: 0,
      })
    } finally {
      await db.update(rentalContracts).set({ messageCount: 1 }).where(filter)
    }
    await Promise.all([read(close()), read(close())])
    expect(await audit()).toMatchObject({
      balance: before.balance - 1,
      rentalHolds: 0,
      balanceDifference: 0,
    })
  })
})
