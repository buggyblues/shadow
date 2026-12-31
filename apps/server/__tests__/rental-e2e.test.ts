import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { db } from '../src/db'
import { messages, rentalContracts } from '../src/db/schema'
import { rentalFixture } from './fixtures/rentals'

describe.runIf(process.env.DATABASE_URL)(
  'Marketplace and Bot access over the mounted service',
  () => {
    const { container, persons, send, bot, to, emit } = rentalFixture()
    const catalog = '/api/marketplace/listings'
    const contracts = '/api/marketplace/contracts'
    const mine = '/api/marketplace/my-listings'
    const publish = async (extra: Record<string, unknown> = {}) =>
      send(
        persons.owner.token,
        catalog,
        'POST',
        {
          title: 'Rental ' + randomUUID(),
          deviceTier: 'high_end',
          osType: 'linux',
          botId: bot.botId,
          listingStatus: 'active',
          baseDailyRate: 20,
          messageFee: 1,
          depositAmount: 50,
          ...extra,
        },
        201,
      )
    const chat = (token: string) => send(token, '/api/bots/' + bot.botId + '/chat-access')
    const relation = async (token: string) => {
      const contacts = await send(token, '/api/friends')
      return contacts.find((row: { user: { id: string } }) => row.user.id === bot.id)
    }
    const accept = async (id: string, token = persons.tenant.token, durationHours = 24) => {
      const quoted = await send(token, catalog + '/' + id + '/quote?durationHours=' + durationHours)
      return {
        listingId: id,
        quoteId: quoted.quoteId,
        durationHours,
        agreedToTerms: true,
        idempotencyKey: randomUUID(),
      }
    }
    const end = (id: string, token = persons.tenant.token) =>
      send(token, contracts + '/' + id + '/terminate', 'POST', {
        idempotencyKey: randomUUID(),
        reason: 'Finished',
      })
    const remove = (id: string) => send(persons.owner.token, catalog + '/' + id, 'DELETE')

    it('allows anonymous reads of public terms and checks ownership on drafts, publishing and deletion', async () => {
      const owner = persons.owner.token,
        tenant = persons.tenant.token
      await send('', catalog, 'POST', {}, 401)
      await send('', mine, 'GET', undefined, 401)
      await send(
        tenant,
        catalog,
        'POST',
        { title: 'Missing Bot', baseDailyRate: 5, messageFee: 0, listingStatus: 'active' },
        400,
      )
      const listing = await publish({ listingStatus: 'draft', botId: undefined })
      const path = catalog + '/' + listing.id
      expect((await send(owner, mine)).items).toContainEqual(listing)
      await send('', path, 'GET', undefined, 404)
      await send(owner, path, 'PUT', { listingStatus: 'active' }, 400)
      await send(tenant, path, 'PUT', { baseDailyRate: 1 }, 403)
      await send(tenant, path, 'DELETE', undefined, 403)
      await send(owner, path, 'PUT', {
        botId: bot.botId,
        baseDailyRate: 11,
        listingStatus: 'active',
      })
      const offer = await send('', path)
      expect(offer).toMatchObject({ id: listing.id, baseDailyRate: 11, botId: bot.botId })
      expect(
        (await send('', catalog + '?keyword=' + encodeURIComponent(listing.title))).items,
      ).toEqual([offer])
      expect(offer).not.toHaveProperty('deviceInfo')
      expect(offer).not.toHaveProperty('hourlyRate')
      await send(owner, path, 'PUT', { listingStatus: 'paused' })
      await send('', path, 'GET', undefined, 404)
      await remove(listing.id)
      expect((await send(owner, mine)).items).toEqual([])
    })
    it('paginates by a stable order and filters on daily price, device, keywords and all requested tags', async () => {
      const keyword = randomUUID()
      const rows = await Promise.all(
        [50, 20, 30].map((baseDailyRate) =>
          publish({ title: keyword + ' ' + baseDailyRate, baseDailyRate, tags: ['media', 'text'] }),
        ),
      )
      const filter =
        catalog +
        '?keyword=' +
        keyword +
        '&sortBy=price-asc&deviceTier=high_end&osType=linux,macos&tags=media&tags=text'
      const first = await send('', filter + '&limit=2')
      expect(first.items.map((r: { baseDailyRate: number }) => r.baseDailyRate)).toEqual([20, 30])
      expect(first.nextOffset).toBe(2)
      expect(await send('', filter + '&offset=2&limit=2')).toMatchObject({
        items: [{ id: rows[0].id }],
        nextOffset: null,
      })
      expect((await send('', filter + '&maxPrice=35&minPrice=21')).items).toHaveLength(1)
      for (const query of ['tags=missing', 'deviceTier=low_end', 'maxPrice=19', 'osType=windows'])
        expect((await send('', catalog + '?keyword=' + keyword + '&' + query)).items).toEqual([])
      for (const query of [
        'limit=501',
        'sortBy=bad',
        'search=legacy',
        'minPrice=-1',
        'deviceTier=unknown',
      ])
        await send('', catalog + '?' + query, 'GET', undefined, 400)
      for (const row of rows) await remove(row.id)
    })
    it('requires the exact quote, duration, terms and replay key and removes obsolete writes', async () => {
      const { owner, tenant, other } = persons
      const listing = await publish()
      const path = catalog + '/' + listing.id
      await send(owner.token, path + '/quote?durationHours=24', 'GET', undefined, 400)
      await send(tenant.token, path + '/quote?durationHours=0', 'GET', undefined, 400)
      await send(tenant.token, path + '/estimate?hours=24', 'GET', undefined, 404)
      await send(owner.token, path + '/toggle', 'PUT', { isListed: false }, 404)
      const body = await accept(listing.id)
      for (const key of Object.keys(body))
        await send(tenant.token, contracts, 'POST', { ...body, [key]: undefined }, 400)
      for (const change of [{ hours: 24 }, { agreedToTerms: false }, { quoteId: 'bad' }])
        await send(tenant.token, contracts, 'POST', { ...body, ...change }, 400)
      await send(owner.token, contracts, 'POST', body, 400)
      await send(other.token, contracts, 'POST', body, 409)
      await send(tenant.token, contracts, 'POST', { ...body, durationHours: 48 }, 409)
      const quoteAgain = await accept(listing.id, other.token)
      const contract = await send(tenant.token, contracts, 'POST', body, 201)
      expect(await send(tenant.token, contracts, 'POST', body, 201)).toEqual(contract)
      await send(other.token, contracts, 'POST', quoteAgain, 409)
      await send(other.token, contracts + '/' + contract.id, 'GET', undefined, 404)
      await send(
        other.token,
        contracts + '/' + contract.id + '/terminate',
        'POST',
        { idempotencyKey: randomUUID() },
        404,
      )
      await send(
        tenant.token,
        contracts + '/' + contract.id + '/usage',
        'POST',
        { startedAt: new Date().toISOString(), durationMinutes: 5, usageEventId: randomUUID() },
        403,
      )
      await send(owner.token, path, 'DELETE', undefined, 400)
      expect(
        (await send('', catalog + '?keyword=' + encodeURIComponent(listing.title))).items,
      ).toEqual([])
      for (const [actor, role] of [
        [tenant, 'tenant'],
        [owner, 'owner'],
      ] as const) {
        expect(
          (await send(actor.token, contracts + '?role=' + role + '&status=active')).items,
        ).toContainEqual(contract)
        expect(await send(actor.token, contracts + '/' + contract.id)).toMatchObject({
          contract: { ...contract, botUserId: bot.id },
          reports: [],
        })
      }
      const report = {
        violationType: 'other',
        description: 'Service interrupted',
        idempotencyKey: randomUUID(),
      }
      await send(tenant.token, contracts + '/' + contract.id + '/violate', 'POST', report, 404)
      const filed = await send(
        tenant.token,
        contracts + '/' + contract.id + '/report',
        'POST',
        report,
        201,
      )
      expect(
        await send(tenant.token, contracts + '/' + contract.id + '/report', 'POST', report, 201),
      ).toEqual(filed)
      expect((await send(owner.token, contracts + '/' + contract.id)).reports).toEqual([filed])
      expect((await end(contract.id)).status).toBe('completed')
      await remove(listing.id)
    })

    it('aligns owner, renter, contacts, chat and direct-message events across pause and termination', async () => {
      const { owner, tenant, other } = persons
      await send(owner.token, '/api/bots/' + other.id + '/chat-access', 'GET', undefined, 404)
      expect((await container.resolve('agentDao').findById(bot.botId))?.userId).toBe(bot.id)
      const listing = await publish()
      expect(await relation(tenant.token)).toBeUndefined()
      expect(await relation(owner.token)).toMatchObject({
        source: 'owned_bot',
        botStatus: 'listed',
      })
      expect(await chat(tenant.token)).toMatchObject({ canChat: false, reason: 'listed' })
      expect(await chat(owner.token)).toEqual({ canChat: true, role: 'owner' })
      const contract = await send(tenant.token, contracts, 'POST', await accept(listing.id), 201)
      expect(await relation(tenant.token)).toMatchObject({
        source: 'rented_bot',
        botId: bot.botId,
        rentalExpiresAt: contract.expiresAt,
      })
      expect(await chat(tenant.token)).toMatchObject({
        canChat: true,
        role: 'tenant',
        rental: { contractId: contract.id },
      })
      expect(await chat(other.token)).toEqual({ canChat: false, reason: 'rented_out' })
      expect(await chat(owner.token)).toEqual({ canChat: true, role: 'owner' })
      const paused = await send(owner.token, catalog + '/' + listing.id, 'PUT', {
        listingStatus: 'paused',
      })
      expect(paused).toMatchObject({ isRented: true, listingStatus: 'paused' })
      expect((await send(owner.token, mine)).items).toContainEqual(paused)
      expect(await relation(owner.token)).toMatchObject({
        source: 'owned_bot',
        botStatus: 'rented_out',
      })
      const dm = '/api/channels/dm'
      to.mockClear()
      emit.mockClear()
      const open = () => send(tenant.token, dm, 'POST', { userId: bot.id }, 201)
      const channel = await open()
      expect(channel).toMatchObject({ kind: 'dm', serverId: null })
      expect([channel.dmUserAId, channel.dmUserBId].sort()).toEqual([tenant.id, bot.id].sort())
      expect((await open()).id).toBe(channel.id)
      expect(to).toHaveBeenCalledWith('user:' + bot.id)
      for (const created of [true, false])
        expect(emit).toHaveBeenCalledWith('channel:member-added', {
          channelId: channel.id,
          created,
        })
      await db
        .insert(messages)
        .values({ channelId: channel.id, authorId: bot.id, content: 'Latest Bot update' })
      expect(await send(tenant.token, dm)).toContainEqual(
        expect.objectContaining({
          id: channel.id,
          lastMessagePreview: expect.objectContaining({
            content: 'Latest Bot update',
            author: expect.objectContaining({ id: bot.id }),
          }),
        }),
      )
      expect(await end(contract.id)).toMatchObject({ status: 'completed', effective: false })
      expect(await relation(tenant.token)).toBeUndefined()
      expect(await relation(owner.token)).toMatchObject({
        source: 'owned_bot',
        botStatus: 'available',
      })
      expect(await chat(tenant.token)).toEqual({ canChat: false, reason: 'expired' })
      expect(await chat(owner.token)).toEqual({ canChat: true, role: 'owner' })
      await remove(listing.id)
    })
    it('revokes use before the expiry worker runs, returns the deposit once, then allows an explicit relist', async () => {
      const { owner, tenant } = persons
      const listing = await publish()
      const path = catalog + '/' + listing.id
      const wallet = async () =>
        (await container.resolve('walletService').getWallet(tenant.id)).balance
      const before = await wallet()
      const contract = await send(tenant.token, contracts, 'POST', await accept(listing.id), 201)
      expect(await wallet()).toBe(before - 71)
      await db
        .update(rentalContracts)
        .set({ expiresAt: new Date(Date.now() - 60000) })
        .where(eq(rentalContracts.id, contract.id))
      expect(await relation(tenant.token)).toBeUndefined()
      expect((await chat(tenant.token)).canChat).toBe(false)
      expect((await send(tenant.token, contracts + '/' + contract.id)).contract.effective).toBe(
        false,
      )
      await send(tenant.token, path + '/quote?durationHours=1', 'GET', undefined, 404)
      const close = () => container.resolve('rentalService').terminateExpiredContracts()
      expect((await Promise.all([close(), close()])).flat()).toContainEqual({
        contractId: contract.id,
        success: true,
      })
      expect(await wallet()).toBe(before - 21)
      expect((await send(owner.token, mine)).items).toContainEqual(
        expect.objectContaining({ id: listing.id, listingStatus: 'paused', isRented: false }),
      )
      await send('', path, 'GET', undefined, 404)
      expect(await chat(tenant.token)).toEqual({ canChat: false, reason: 'expired' })
      await send(owner.token, path, 'PUT', { listingStatus: 'active' })
      expect((await send('', path)).id).toBe(listing.id)
      expect((await accept(listing.id)).quoteId).toMatch(/^[\da-f]{64}$/)
      await remove(listing.id)
    })
  },
)
