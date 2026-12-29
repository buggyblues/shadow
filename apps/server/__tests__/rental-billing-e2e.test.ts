import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { beforeAll, describe, expect, it } from 'vitest'
import { db } from '../src/db'
import * as schema from '../src/db/schema'
import { rentalFixture } from './fixtures/rentals'

describe.runIf(process.env.DATABASE_URL)(
  'Daily rent, prepaid messages and final settlement',
  () => {
    const { req, bot, persons, container } = rentalFixture()
    const json = <T>(res: Response) => res.json() as Promise<T>
    let ownerToken: string, tenantToken: string, tenantUserId: string, botId: string
    let listingId: string, contractId: string, quoteId: string
    beforeAll(() => {
      ownerToken = persons.owner.token
      tenantToken = persons.tenant.token
      tenantUserId = persons.tenant.id
      botId = bot.botId
    })
    it('should create a listing with daily pricing fields', async () => {
      const res = await req('POST', '/api/marketplace/listings', {
        token: ownerToken,
        body: {
          title: 'Billing Test Bot',
          description: 'Testing new billing model',
          botId,
          deviceTier: 'mid_range',
          osType: 'macos',
          baseDailyRate: 500,
          messageFee: 10,
          depositAmount: 100,
          tokenFeePassthrough: true,
          listingStatus: 'active',
        },
      })

      expect(res.status).toBe(201)
      const data = await json<{
        id: string
        baseDailyRate: number
        messageFee: number
      }>(res)
      expect(data.id).toBeDefined()
      expect(data.baseDailyRate).toBe(500)
      expect(data.messageFee).toBe(10)
      expect(data).not.toHaveProperty('pricingVersion')
      listingId = data.id
    })

    it('quotes only the first day, deposit and fees due at signing', async () => {
      const response = await req('GET', `/api/marketplace/listings/${listingId}/quote`, {
        token: tenantToken,
        query: { durationHours: '72' },
      })
      expect(response.status).toBe(200)
      const quote = await response.json()
      expect(quote).toMatchObject({
        offer: { baseDailyRate: 500, messageFee: 10, depositAmount: 100 },
        firstDayFee: 25,
        dueNow: 625,
      })
      quoteId = quote.quoteId
    })

    it('rolls back deposit, contract and first-day usage when the first payment fails', async () => {
      const tenant = eq(schema.wallets.userId, tenantUserId)
      const service = container.resolve('rentalService')
      await db.update(schema.wallets).set({ balance: 101 }).where(tenant)
      try {
        await expect(
          service.signContract(tenantUserId, {
            listingId: listingId,
            agreedToTerms: true,
            durationHours: 72,
            quoteId,
            idempotencyKey: randomUUID(),
          }),
        ).rejects.toMatchObject({ code: 'WALLET_INSUFFICIENT_BALANCE' })
        expect((await db.select().from(schema.wallets).where(tenant))[0]?.balance).toBe(101)
        expect(
          await db
            .select()
            .from(schema.rentalContracts)
            .where(eq(schema.rentalContracts.listingId, listingId)),
        ).toHaveLength(0)
      } finally {
        await db.update(schema.wallets).set({ balance: 50000 }).where(tenant)
      }
    })

    it('should sign a daily contract and charge first day baseDailyRate', async () => {
      // Get tenant balance before signing
      const walletService = container.resolve('walletService')
      const walletBefore = await walletService.getWallet(tenantUserId)
      const balanceBefore = walletBefore!.balance

      const sign = () =>
        req('POST', '/api/marketplace/contracts', {
          token: tenantToken,
          body: {
            listingId: listingId,
            durationHours: 72,
            quoteId,
            idempotencyKey: randomUUID(),
            agreedToTerms: true,
          },
        })

      const attempts = await Promise.all([sign(), sign()])
      expect(attempts.map((r) => r.status).sort()).toEqual([201, 409])
      const res = attempts.find((r) => r.status === 201)!
      const data = await json<{
        id: string
        baseDailyRate: number
        messageFee: number
        status: string
      }>(res)
      expect(data).not.toHaveProperty('pricingVersion')
      expect(data.baseDailyRate).toBe(500)
      expect(data.messageFee).toBe(10)
      expect(data.status).toBe('active')
      contractId = data.id

      // Verify balance was reduced by deposit + first day's base daily rate + platform fee
      const walletAfter = await walletService.getWallet(tenantUserId)
      const balanceAfter = walletAfter!.balance
      // deposit=100, first day cost=500, platformFee=ceil(500*500/10000)=25
      // Total deducted: 100 + 500 + 25 = 625
      expect(balanceBefore - balanceAfter).toBe(625)
    })

    it('should include daily fields in contract detail', async () => {
      const res = await req('GET', `/api/marketplace/contracts/${contractId}`, {
        token: tenantToken,
      })

      expect(res.status).toBe(200)
      const { contract: data } = await res.json()
      expect(data.baseDailyRate).toBe(500)
      expect(data.messageFee).toBe(10)
      expect(data).not.toHaveProperty('pricingVersion')
      expect(data.messageCount).toBe(0)
      // totalCost should reflect first-day charge
      expect(data.totalCost).toBeGreaterThan(0)
    })

    it('should increment message count on the contract', async () => {
      const rentalContractDao = container.resolve('rentalContractDao')

      // Increment message count 3 times
      await rentalContractDao.incrementMessageCount(contractId)
      await rentalContractDao.incrementMessageCount(contractId)
      await rentalContractDao.incrementMessageCount(contractId)

      // Verify via contract detail
      const res = await req('GET', `/api/marketplace/contracts/${contractId}`, {
        token: tenantToken,
      })

      expect(res.status).toBe(200)
      const { contract: data } = await res.json()
      expect(data.messageCount).toBe(3)
    })

    it('should bill daily contract with daily base + message fees', async () => {
      const rentalService = container.resolve('rentalService')
      const walletService = container.resolve('walletService')
      // Manipulate lastBilledDailyAt to simulate 1 day passing
      const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000)
      await db
        .update(schema.rentalContracts)
        .set({ lastBilledDailyAt: oneDayAgo })
        .where(eq(schema.rentalContracts.id, contractId))

      const wBefore1 = await walletService.getWallet(tenantUserId)
      const balanceBefore = wBefore1!.balance

      const cycles = await Promise.all([
        rentalService.billActiveContracts(),
        rentalService.billActiveContracts(),
      ])
      const results = cycles.flat().filter((item) => item.contractId === contractId)
      for (const result of results) expect(result.success, result.error).toBe(true)
      expect(results.map((r) => r.billed).sort((a, b) => a - b)).toEqual([0, 557])

      const wAfter1 = await walletService.getWallet(tenantUserId)
      const balanceAfter = wAfter1!.balance

      // Should have charged: baseDailyRate (500) + 3 unbilled messages * 10 = 530, plus platformFee
      const charged = balanceBefore - balanceAfter
      expect(charged).toBe(557)

      // Verify message count tracking was updated (lastBilledMessageCount should now be 3)
      const contractRes = await req('GET', `/api/marketplace/contracts/${contractId}`, {
        token: tenantToken,
      })
      expect(contractRes.status).toBe(200)
      const { contract: contractData } = await contractRes.json()
      expect(contractData.totalCost).toBe(1082)
    })

    it('should only charge daily base fee when no new messages', async () => {
      const rentalService = container.resolve('rentalService')
      const walletService = container.resolve('walletService')

      // Simulate another day passing
      const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000)
      await db
        .update(schema.rentalContracts)
        .set({ lastBilledDailyAt: oneDayAgo })
        .where(eq(schema.rentalContracts.id, contractId))

      const wBefore2 = await walletService.getWallet(tenantUserId)
      const balanceBefore = wBefore2!.balance

      const cycle = await rentalService.billActiveContracts()
      const result = cycle.find((item) => item.contractId === contractId)
      expect(result?.success, result?.error).toBe(true)

      const wAfter2 = await walletService.getWallet(tenantUserId)
      const balanceAfter = wAfter2!.balance
      const charged = balanceBefore - balanceAfter

      // Only daily base (500) + platform fee (ceil(500*500/10000)=25) = 525
      // No message fees since lastBilledMessageCount catches up
      expect(charged).toBe(525)
      const records = await container.resolve('rentalUsageDao').findByContractId(contractId)
      expect(records).toHaveLength(3)
      for (const record of records) {
        const entries = await db
          .select()
          .from(schema.walletTransactions)
          .where(eq(schema.walletTransactions.referenceId, record.id))
        expect(entries.map((row) => row.amount).sort((a, b) => a - b)).toEqual([
          -record.totalCost,
          record.totalCost - record.platformFee,
        ])
      }
    })

    it('can retry a failed debit with the original counter and no orphan usage', async () => {
      const service = container.resolve('rentalService')
      const contracts = container.resolve('rentalContractDao')
      await contracts.incrementMessageCount(contractId)
      const wallet = await container.resolve('walletService').getWallet(tenantUserId)
      const tenant = eq(schema.wallets.userId, tenantUserId)
      await db.update(schema.wallets).set({ balance: 0 }).where(tenant)
      try {
        const failed = (await service.billActiveContracts()).find(
          (r) => r.contractId === contractId,
        )
        expect(failed?.success).toBe(false)
        expect((await contracts.findById(contractId))?.lastBilledMessageCount).toBe(3)
        expect(await container.resolve('rentalUsageDao').findByContractId(contractId)).toHaveLength(
          3,
        )
      } finally {
        await db.update(schema.wallets).set({ balance: wallet!.balance }).where(tenant)
      }
      const retried = (await service.billActiveContracts()).find((r) => r.contractId === contractId)
      expect(retried).toMatchObject({ billed: 11, success: true })
      expect((await contracts.findById(contractId))?.lastBilledMessageCount).toBe(4)
    })

    it('does not backfill an offline day on the next heartbeat', async () => {
      const agents = container.resolve('agentDao')
      await agents.updateStatus(botId, 'stopped')
      const run = async () =>
        (await container.resolve('rentalService').billActiveContracts()).find(
          (r) => r.contractId === contractId,
        )
      await db
        .update(schema.rentalContracts)
        .set({ lastBilledDailyAt: new Date(Date.now() - 86400000) })
        .where(eq(schema.rentalContracts.id, contractId))
      expect(await run()).toMatchObject({ billed: 0, success: true })
      await agents.updateStatus(botId, 'running')
      await agents.updateHeartbeat(botId)
      expect(await run()).toMatchObject({ billed: 0, success: true })
    })

    it('should terminate daily contract and refund deposit', async () => {
      const walletService = container.resolve('walletService')
      const wBefore3 = await walletService.getWallet(tenantUserId)
      const balanceBefore = wBefore3!.balance

      const res = await req('POST', `/api/marketplace/contracts/${contractId}/terminate`, {
        token: tenantToken,
        body: { reason: 'Testing termination', idempotencyKey: randomUUID() },
      })

      expect(res.status).toBe(200)

      // Deposit should be refunded
      const wAfter3 = await walletService.getWallet(tenantUserId)
      const balanceAfter = wAfter3!.balance
      expect(balanceAfter - balanceBefore).toBe(100)
    })

    it('should include daily fields in tenant contract list', async () => {
      const res = await req('GET', '/api/marketplace/contracts', {
        token: tenantToken,
        query: { role: 'tenant' },
      })

      expect(res.status).toBe(200)
      const data = await json<{
        items: {
          id: string
          baseDailyRate?: number
          totalCost: number
        }[]
      }>(res)
      const contract = data.items.find((c) => c.id === contractId)
      expect(contract).toBeDefined()
      expect(contract!.totalCost).toBeGreaterThan(0)
    })
  },
)
