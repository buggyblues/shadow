import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { serve } from '@hono/node-server'
import { ShadowClient } from '@shadowob/sdk'
import { inArray } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../src/bootstrap/application'
import { createAppContainer } from '../src/bootstrap/services'
import { db } from '../src/db'
import { users } from '../src/db/schema'

describe.runIf(process.env.DATABASE_URL)('Agent rental SDKs over HTTP', () => {
  const ids: string[] = []
  const container = createAppContainer(db)
  const wallets = container.resolve('walletService')
  let http: ReturnType<typeof serve>, origin: string, botId: string
  async function create() {
    const name = 'r' + randomUUID().slice(0, 10)
    const row = await container
      .resolve('userDao')
      .create({ username: name, email: name + '@example.invalid', passwordHash: 'test-only' })
    ids.push(row!.id)
    const token = (await container.resolve('accountCredentials').createSessionTokens(row!))
      .accessToken
    return { id: row!.id, token, client: new ShadowClient(origin, token) }
  }
  type User = Awaited<ReturnType<typeof create>>
  let owner: User, tenant: User
  beforeAll(async () => {
    const app = createApp(container)
    http = serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch })
    if (!http.listening) await once(http, 'listening')
    const address = http.address()
    if (!address || typeof address === 'string') throw new Error('Missing test address')
    origin = 'http://127.0.0.1:' + address.port
    owner = await create()
    tenant = await create()
    const agent = await owner.client.createBot({
      name: 'Profile',
      username: 'bot' + randomUUID().slice(0, 12),
      botMode: 'shareable',
      config: { lastToken: 'ignored' },
    })
    ids.push(agent.userId)
    botId = agent.id
    expect(agent).not.toHaveProperty('token')
    expect(agent.config).not.toHaveProperty('lastToken')
    await container
      .resolve('ledgerService')
      .credit({ userId: tenant.id, amount: 100, type: 'topup', note: 'Test funds' })
  })
  afterAll(async () => {
    if (http) await new Promise<void>((done) => http.close(() => done()))
    if (ids.length) await db.delete(users).where(inArray(users.id, ids))
  })

  it('preserves the listed price, checks the quote, and never signs or reports a charge implicitly', async () => {
    const seller = owner.client,
      buyer = tenant.client
    const tag = 'ts' + randomUUID().slice(0, 10)
    const listing = await seller.createListing({
      botId,
      title: tag,
      description: 'Integration',
      listingStatus: 'active',
      tags: [tag, 'other'],
      baseDailyRate: 18,
      messageFee: 0,
    })
    expect(listing).toMatchObject({
      listingStatus: 'active',
      baseDailyRate: 18,
      messageFee: 0,
    })
    expect(
      (await seller.updateListing(listing.id, { listingStatus: 'paused' })).listingStatus,
    ).toBe('paused')
    expect(
      (await seller.updateListing(listing.id, { listingStatus: 'active' })).listingStatus,
    ).toBe('active')
    expect((await seller.listMyListings()).items[0]?.id).toBe(listing.id)
    const query = { tags: [tag, 'other'], keyword: tag, minPrice: 18 }
    expect((await buyer.browseListings(query)).items).toHaveLength(1)
    expect((await buyer.browseListings({ ...query, minPrice: 19 })).items).toHaveLength(0)
    expect((await buyer.browseListings({ ...query, tags: [tag, 'absent'] })).items).toHaveLength(0)
    const initial = await buyer.getRentalQuote(listing.id, 2)
    await expect(
      buyer.signContract({
        listingId: listing.id,
        durationHours: 2,
        agreedToTerms: false,
        quoteId: initial.quoteId,
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toThrow('RENTAL_TERMS_REQUIRED')
    const before = (await wallets.getWallet(tenant.id)).balance
    await seller.updateListing(listing.id, {
      baseDailyRate: 21,
      messageFee: 5,
      depositAmount: 15,
    })
    const command = {
      listingId: listing.id,
      durationHours: 2,
      agreedToTerms: true,
      idempotencyKey: randomUUID(),
    }
    await expect(
      buyer.signContract({ ...command, quoteId: initial.quoteId }),
    ).rejects.toMatchObject({ status: 409 })
    const quote = await buyer.getRentalQuote(listing.id, 2)
    expect(quote).toMatchObject({ dueNow: 38, firstDayFee: 2 })
    const sign = () => buyer.signContract({ ...command, quoteId: quote.quoteId })
    const row = await sign()
    expect((await sign()).id).toBe(row.id)
    expect((await wallets.getWallet(tenant.id)).balance).toBe(before - 38)
    expect(Date.parse(row.expiresAt!) - Date.parse(row.startsAt)).toBe(2 * 3600000)
    expect((await buyer.listContracts({ role: 'tenant' })).items[0]?.id).toBe(row.id)
    const agent = new ShadowClient(origin, (await seller.rotateBotCredential(botId)).token)
    const reported = await agent.recordUsageSession(row.id, {
      startedAt: new Date().toISOString(),
      durationMinutes: 1,
      tokensConsumed: 500,
      usageEventId: randomUUID(),
    })
    expect(reported).toMatchObject({ billingStatus: 'pending', totalCost: 0, success: true })
    const pending = (await buyer.listRentalUsage(row.id)).items.find((x) => x.id === reported.id)
    expect(pending).toMatchObject({ pendingAmount: 2 })
    const approve = { expectedAmount: 2, decision: 'approved', idempotencyKey: randomUUID() }
    expect(await buyer.reviewRentalUsage(row.id, reported.id, approve)).toMatchObject({
      billingStatus: 'approved',
      totalCost: 2,
    })
    expect((await buyer.reviewRentalUsage(row.id, reported.id, approve)).totalCost).toBe(2)
    expect((await buyer.terminateContract(row.id, { idempotencyKey: randomUUID() })).status).toBe(
      'completed',
    )
    expect((await wallets.getWallet(tenant.id)).balance).toBe(before - 25)
    expect((await seller.getContract(row.id)).contract.totalCost).toBe(25)
    await seller.deleteListing(listing.id)
  })
  it.runIf(process.env.SHADOW_TEST_PYTHON === '1')(
    'maps Python keyword arguments to the same tariff and finite lease',
    async () => {
      const cwd = resolve(import.meta.dirname, '../../../packages/sdk-python')
      const before = (await wallets.getWallet(tenant.id)).balance
      const output = await new Promise<string>((done, reject) => {
        const proc = execFile(
          'python3',
          ['-B', 'tests/rental_loopback.py'],
          {
            cwd,
            timeout: 15000,
            env: { PATH: process.env.PATH, HOME: process.env.HOME, NO_PROXY: '*', PYTHONPATH: cwd },
          },
          (err, stdout, stderr) => (err ? reject(new Error(stderr.slice(-800))) : done(stdout)),
        )
        proc.stdin!.end(JSON.stringify({ origin, owner: owner.token, tenant: tenant.token, botId }))
      })
      const { contract: row } = await tenant.client.getContract(JSON.parse(output).contractId)
      expect(row).toMatchObject({ baseDailyRate: 19, status: 'completed', totalCost: 20 })
      expect(Date.parse(row.expiresAt!) - Date.parse(row.startsAt)).toBe(4 * 3600000)
      expect((await wallets.getWallet(tenant.id)).balance).toBe(before - 20)
    },
  )
})
