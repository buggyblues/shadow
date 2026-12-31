import { randomUUID } from 'node:crypto'
import { and, eq, inArray } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '../src/db'
import { commerceIdempotencyKeys, commerceOffers, members, servers, users } from '../src/db/schema'
import { businessFixture, origin } from './fixtures/business'
import { messageBucket } from './fixtures/message-bucket'

describe.runIf(process.env.DATABASE_URL)(
  'First-party storefront, inventory and seller ledger',
  () => {
    const { account, container } = businessFixture()
    type Person = Awaited<ReturnType<typeof account>>
    let buyer: Person, seller: Person, peer: Person
    let shop: string
    async function json(request: Promise<Response>, status = 200) {
      const response = await request
      const data = await response.json()
      expect(response.status, JSON.stringify(data).slice(0, 145)).toBe(status)
      return data
    }
    const catalog = () => '/shops/' + shop + '/products'
    const product = (id: string, user = buyer, status = 200) =>
      json(user.request('/products/' + id), status)
    const wallet = async (user: Person) => Number((await json(user.request('/wallet'))).balance)
    const update = (id: string, fields: Record<string, unknown>, status = 200) =>
      json(
        seller.request(catalog() + '/' + id, 'PUT', { idempotencyKey: randomUUID(), ...fields }),
        status,
      )
    const draft = () => ({
      name: 'Downloadable template',
      slug: randomUUID(),
      type: 'entitlement',
      basePrice: 100,
      entitlementConfig: {
        resourceType: 'template',
        resourceId: randomUUID(),
        capability: 'use',
        repeatable: false,
      },
      idempotencyKey: randomUUID(),
    })
    beforeAll(async () => {
      vi.stubEnv('SHADOWOB_COMMERCE_SETTLEMENT_DELAY_DAYS', '0')
      vi.stubEnv('SHADOWOB_COMMERCE_PLATFORM_FEE_BPS', '0')
      ;[buyer, seller, peer] = await Promise.all([account(), account(), account()])
      const stores = await Promise.all([
        json(seller.request('/me/shop')),
        json(seller.request('/me/shop')),
      ])
      expect(stores[0].id).toBe(stores[1].id)
      shop = stores[0].id
      for (const person of [buyer, peer]) {
        await container
          .resolve('ledgerService')
          .credit({ userId: person.id, type: 'topup', amount: 5000 })
      }
    })
    afterAll(async () => {
      vi.unstubAllEnvs()
      if (seller && buyer && peer)
        await db.delete(users).where(inArray(users.id, [buyer.id, peer.id, seller.id]))
    })

    it('publishes a draft and default offer together, checks ownership and preserves purchased rights after archival', async () => {
      const tag = 'starter' + randomUUID().slice(0, 8)
      const input = { ...draft(), tags: [tag] }
      const save = () => json(seller.request(catalog(), 'POST', input), 201)
      const [created, retry] = await Promise.all([save(), save()])
      expect(created.id).toBe(retry.id)
      expect(created.status).toBe('draft')
      expect(created.defaultOfferId).toBeTruthy()
      await json(peer.request(catalog(), 'POST', input), 403)
      await json(seller.request(catalog(), 'POST', { ...input, basePrice: 200 }), 409)
      await product(created.id, buyer, 404)
      const manage = '/shops/' + shop + '/products?status=draft'
      expect((await json(seller.request(manage))).items[0].id).toBe(created.id)
      await json(peer.request(manage), 403)
      await update(
        created.id,
        {
          status: 'active',
          entitlementConfig: { resourceType: 'workspace_file', resourceId: randomUUID() },
        },
        403,
      )
      expect((await product(created.id, seller)).status).toBe('draft')
      const published = await update(created.id, {
        status: 'active',
        globalPublic: true,
        expectedUpdatedAt: created.updatedAt,
      })
      expect(published.defaultOfferId).toBe(created.defaultOfferId)
      await update(created.id, { name: 'stale', expectedUpdatedAt: created.updatedAt }, 409)
      const record = await product(created.id)
      expect(record).toMatchObject({ globalPublic: true, name: created.name, status: 'active' })
      const [promotion] = await db
        .insert(commerceOffers)
        .values({
          shopId: shop,
          productId: record.id,
          originKind: 'user',
          visibility: 'private',
          priceOverride: 2,
          sellerUserId: seller.id,
        })
        .returning()
      await json(
        buyer.request('/commerce/offers/' + promotion!.id + '/purchase', 'POST', {
          expectedAmount: 2,
          idempotencyKey: randomUUID(),
        }),
        403,
      )
      const hidden = 'draft-' + tag
      await json(seller.request(catalog(), 'POST', { ...draft(), tags: [hidden] }), 201)
      const path = '/discover/marketplace/products?tag=' + tag
      const browse = async () => json(buyer.request(path))
      const publish = async (visibility: string) =>
        json(seller.request('/me/shop', 'POST', { name: tag, visibility }))
      expect((await browse()).total).toBe(0)
      await publish('public')
      const filtered = catalog() + '?tag=' + tag + '&keyword=' + tag
      expect(await json(buyer.request(filtered))).toMatchObject({
        total: 1,
        items: [{ id: record.id }],
        tags: [tag],
      })
      expect(await json(buyer.request(filtered + '&offset=1'))).toMatchObject({
        total: 1,
        items: [],
        tags: [tag],
      })
      const absent = await json(buyer.request(catalog() + '?tag=' + hidden))
      expect(absent.total).toBe(0)
      expect(absent.tags).not.toContain(hidden)
      expect(absent.tags).toContain(tag)
      const {
        products: [card],
        total,
      } = await browse()
      expect(total).toBe(1)
      expect(card).toMatchObject({
        id: record.id,
        defaultOfferId: created.defaultOfferId,
        price: 100,
        shop: { id: shop },
      })
      expect(await json(buyer.request(path + '&offset=1'))).toMatchObject({
        products: [],
        total: 1,
        hasMore: false,
      })
      const categories = () => json(buyer.request('/discover/marketplace/categories?q=' + tag))
      const marketplace = () => json(buyer.request('/discover/business?limit=48&q=' + tag))
      expect((await categories()).categories).toContainEqual(
        expect.objectContaining({ tag, productCount: 1 }),
      )
      expect((await marketplace()).products).toEqual([card])
      expect((await marketplace()).shops).toContainEqual(
        expect.objectContaining({ id: shop, productCount: 1 }),
      )
      const state = async (visibility: string, expiresAt: Date | null) =>
        db
          .update(commerceOffers)
          .set({ visibility, expiresAt })
          .where(eq(commerceOffers.id, card.defaultOfferId))
      await state('public', new Date(1))
      expect((await browse()).total).toBe(0)
      await db
        .update(commerceOffers)
        .set({ visibility: 'public' })
        .where(eq(commerceOffers.id, promotion!.id))
      await state('login_required', null)
      expect((await browse()).total).toBe(0)
      expect((await categories()).categories.map((x: { tag: string }) => x.tag)).not.toContain(tag)
      await state('public', null)
      await publish('private')
      expect((await marketplace()).products).toEqual([])
      await publish('public')
      await db
        .update(commerceOffers)
        .set({ status: 'paused' })
        .where(eq(commerceOffers.id, card.defaultOfferId))
      await update(created.id, { name: 'Do not republish a paused offer' }, 409)
      const balanceBefore = await wallet(buyer)
      await json(
        buyer.request(catalog() + '/' + record.id + '/purchase', 'POST', {
          expectedAmount: 100,
          idempotencyKey: randomUUID(),
        }),
        400,
      )
      await json(
        buyer.request('/shops/' + shop + '/orders', 'POST', {
          items: [{ productId: record.id, quantity: 1 }],
          idempotencyKey: randomUUID(),
          expectedAmount: 100,
        }),
        409,
      )
      expect(await wallet(buyer)).toBe(balanceBefore)
      expect((await browse()).total).toBe(0)
      await update(record.id, { status: 'active' })
      expect((await browse()).total).toBe(1)
      const result = await json(
        buyer.request('/shops/' + card.shop.id + '/products/' + card.id + '/purchase', 'POST', {
          expectedAmount: card.price,
          idempotencyKey: randomUUID(),
        }),
        201,
      )
      expect(result.order.totalAmount).toBe(100)
      expect((await json(seller.request('/economy/settlements/summary'))).availableBalance).toBe(
        100,
      )
      const settles = await Promise.all(
        [1, 2].map(() => json(seller.request('/economy/settlements/settle', 'POST', {}))),
      )
      expect(settles.flatMap((payload) => payload.settlements)).toHaveLength(1)
      expect((await json(seller.request('/economy/settlements'))).settlements[0]).toMatchObject({
        status: 'settled',
        netAmount: 100,
      })
      expect(await wallet(seller)).toBe(100)
      await json(seller.request(catalog() + '/' + record.id, 'DELETE'))
      await product(record.id, buyer, 404)
      expect((await browse()).total).toBe(0)
      await json(
        peer.request(catalog() + '/' + record.id + '/purchase', 'POST', {
          expectedAmount: 100,
          idempotencyKey: randomUUID(),
        }),
        400,
      )
      expect(
        (await json(buyer.request('/entitlements/' + result.entitlement.id + '/verify'))).active,
      ).toBe(true)
    })

    it('keeps order, shipping details and seller money consistent through delivery, payout and full refund', async () => {
      const item = await json(
        seller.request(catalog(), 'POST', {
          name: 'Printed poster',
          slug: randomUUID(),
          type: 'physical',
          basePrice: 1,
          status: 'active',
          specNames: ['Width'],
          skus: [
            { price: 120, stock: 1, specValues: ['40cm'] },
            { price: 200, stock: 2, specValues: ['60cm'] },
          ],
          idempotencyKey: randomUUID(),
        }),
        201,
      )
      const id = item.id,
        sku = item.skus.find((row: { price: number }) => row.price === 120)
      const url = '/shops/' + shop + '/orders'
      const shippingAddress = {
        name: 'Test recipient',
        phone: '555-0100',
        address: 'Test delivery address',
      }
      const body = {
        idempotencyKey: randomUUID(),
        items: [{ productId: id, skuId: sku.id, quantity: 1 }],
        expectedAmount: 120,
        shippingAddress,
      }
      const original = await wallet(buyer)
      const earned = await wallet(seller)
      await json(
        buyer.request(url, 'POST', { ...body, items: [{ productId: id }], expectedAmount: 1 }),
        400,
      )
      await json(buyer.request(url, 'POST', { ...body, expectedAmount: 119 }), 409)
      const order = await json(buyer.request(url, 'POST', body), 201)
      expect(order).toMatchObject({
        status: 'paid',
        shippingAddress,
        items: [{ skuId: sku.id, price: 120, quantity: 1 }],
      })
      expect((await json(buyer.request(url, 'POST', body), 201)).id).toBe(order.id)
      await json(
        buyer.request(url, 'POST', {
          ...body,
          shippingAddress: { ...shippingAddress, address: 'Changed' },
        }),
        409,
      )
      const [retry] = await db
        .select()
        .from(commerceIdempotencyKeys)
        .where(eq(commerceIdempotencyKeys.key, body.idempotencyKey))
      expect(JSON.stringify(retry?.response)).not.toContain(shippingAddress.address)
      expect(await wallet(buyer)).toBe(original - 120)
      await json(peer.request(url, 'POST', { ...body, idempotencyKey: randomUUID() }), 400)
      await update(id, { name: 'stale stock', skus: [{ ...sku, stock: 4, expectedStock: 1 }] }, 409)
      await update(id, { name: 'another name', skus: [{ ...sku, id: randomUUID() }] }, 400)
      expect((await product(id)).name).toBe(item.name)
      await json(peer.request(url), 403)
      await json(peer.request('/orders/' + order.id), 403)
      const purchaseHistory = '/orders?shopId=' + shop + '&status=paid'
      expect((await json(buyer.request(purchaseHistory))).items[0]).toMatchObject({
        id: order.id,
        shippingAddress,
      })
      expect((await json(seller.request(purchaseHistory))).items).toEqual([])
      await json(seller.request(purchaseHistory + '&buyerId=' + buyer.id), 400)
      await json(seller.request(url + '?shopId=' + shop), 400)
      expect((await json(seller.request(url + '?status=paid'))).items[0].shippingAddress).toEqual(
        shippingAddress,
      )
      const change = (status: string, user = seller, expected = 200) =>
        json(
          user.request(url + '/' + order.id + '/status', 'PUT', {
            status,
            ...(status === 'shipped' ? { trackingNo: 'TEST-ORDER' } : {}),
          }),
          expected,
        )
      await change('completed', seller, 400)
      await change('processing', buyer, 403)
      await change('processing')
      await change('shipped')
      const completed = await json(buyer.request('/orders/' + order.id + '/complete', 'POST', {}))
      expect(completed).toMatchObject({ status: 'completed', trackingNo: 'TEST-ORDER' })
      expect(await wallet(seller)).toBe(earned + 114)
      await Promise.all([change('refunded'), change('refunded')])
      expect(await wallet(seller)).toBe(earned)
      expect(
        (await product(id)).skus.find((line: { id: string }) => line.id === sku.id).stock,
      ).toBe(0)
      expect(await wallet(buyer)).toBe(original)
      expect((await json(buyer.request(url, 'POST', body), 201)).status).toBe('refunded')
    })

    it('requires explicit publication for an unpriced catalog and never creates offers on checkout', async () => {
      const productInput = { ...draft(), status: 'active', skus: [{ price: 100, stock: 1 }] }
      const item = await json(seller.request(catalog(), 'POST', productInput), 201)
      await db.delete(commerceOffers).where(eq(commerceOffers.id, item.defaultOfferId))
      const amount = await wallet(buyer)
      const input = { idempotencyKey: randomUUID(), expectedAmount: 100 }
      const direct = () => buyer.request(catalog() + '/' + item.id + '/purchase', 'POST', input)
      const basket = () =>
        buyer.request('/shops/' + shop + '/orders', 'POST', {
          ...input,
          items: [{ productId: item.id, quantity: 1 }],
        })
      for (const attempt of [direct, basket])
        expect(await json(attempt(), 409)).toMatchObject({ code: 'OFFER_PUBLICATION_REQUIRED' })
      await update(item.id, { name: 'Unapproved' }, 409)
      expect(
        await db.select().from(commerceOffers).where(eq(commerceOffers.productId, item.id)),
      ).toHaveLength(0)
      expect(await wallet(buyer)).toBe(amount)
      expect((await product(item.id)).skus[0].stock).toBe(1)
      const [first, second] = await Promise.all([
        update(item.id, { status: 'active' }),
        update(item.id, { status: 'active' }),
      ])
      expect(first.defaultOfferId).toBeTruthy()
      expect(first.defaultOfferId).toBe(second.defaultOfferId)
      expect(
        await db.select().from(commerceOffers).where(eq(commerceOffers.productId, item.id)),
      ).toHaveLength(1)
      const paid = await json(direct(), 201)
      expect(paid.order.totalAmount).toBe(100)
      expect(await wallet(buyer)).toBe(amount - 100)
    })

    it('checks the actual single SKU, rejects omitted multi-variant purchases and restores cancelled stock', async () => {
      const payload = { ...draft(), status: 'active', skus: [{ price: 100, stock: 1 }] }
      const item = await json(seller.request(catalog(), 'POST', payload), 201)
      const purchase = (who: Person) =>
        who.request(catalog() + '/' + item.id + '/purchase', 'POST', {
          idempotencyKey: randomUUID(),
          expectedAmount: 100,
        })
      const results = await Promise.all([purchase(buyer), purchase(peer)])
      expect(results.filter((r) => r.status === 201)).toHaveLength(1)
      expect((await product(item.id)).skus[0].stock).toBe(0)
      await update(item.id, {
        skus: [
          { id: item.skus[0].id, price: 100, stock: 1 },
          { price: 200, stock: 1 },
        ],
      })
      const invalid = await purchase(peer)
      expect(invalid.status).toBe(400)
      expect(await invalid.json()).toMatchObject({ code: 'SKU_REQUIRED' })
      const physical = await json(
        seller.request(catalog(), 'POST', {
          name: 'Book',
          slug: randomUUID(),
          basePrice: 90,
          status: 'active',
          skus: [{ price: 90, stock: 3 }],
          idempotencyKey: randomUUID(),
        }),
        201,
      )
      const before = await wallet(buyer)
      const order = await json(
        buyer.request('/shops/' + shop + '/orders', 'POST', {
          idempotencyKey: randomUUID(),
          items: [{ productId: physical.id, quantity: 2 }],
          expectedAmount: 180,
        }),
        201,
      )
      expect(order.items[0].skuId).toBe(physical.skus[0].id)
      expect((await product(physical.id)).skus[0].stock).toBe(1)
      const path = '/orders/' + order.id + '/cancel'
      await json(peer.request(path, 'POST', {}), 403)
      const cancelled = await json(buyer.request(path, 'POST', {}))
      expect(await json(buyer.request(path, 'POST', {}))).toEqual(cancelled)
      expect((await product(physical.id)).skus[0].stock).toBe(3)
      expect(await wallet(buyer)).toBe(before)
    })

    it('revokes delegated selling immediately and binds cart changes to the current community', async () => {
      const teams = await db
        .insert(servers)
        .values(
          ['One', 'Two'].map((name) => ({
            name,
            ownerId: seller.id,
            inviteCode: randomUUID().slice(0, 8),
          })),
        )
        .returning()
      const prefix = (n: number) => '/servers/' + teams[n]!.id + '/shop'
      const group = await json(buyer.request(prefix(0)))
      await json(buyer.request(prefix(1)))
      await db.insert(members).values({ serverId: teams[0]!.id, userId: peer.id, role: 'admin' })
      const path = '/shops/' + group.id + '/products'
      const item = await json(peer.request(path, 'POST', { ...draft(), status: 'active' }), 201)
      await db
        .update(members)
        .set({ role: 'member' })
        .where(and(eq(members.userId, peer.id), eq(members.serverId, teams[0]!.id)))
      await json(peer.request(path + '/' + item.id, 'DELETE'), 403)
      const add = () =>
        json(buyer.request(prefix(0) + '/cart', 'POST', { productId: item.id }), 201)
      await Promise.all([add(), add(), add()])
      const rows = await json(buyer.request(prefix(0) + '/cart'))
      expect(rows).toHaveLength(1)
      await json(buyer.request(prefix(1) + '/cart/' + rows[0].id, 'DELETE'), 404)
      const sale = await json(
        buyer.request(path + '/' + item.id + '/purchase', 'POST', {
          expectedAmount: 100,
          idempotencyKey: randomUUID(),
        }),
        201,
      )
      const lines = await json(seller.request('/economy/settlements'))
      expect(
        lines.settlements.some((line: { sourceId: string }) => line.sourceId === sale.order.id),
      ).toBe(true)
      const delegated = await json(peer.request('/economy/settlements'))
      expect(delegated.settlements).toHaveLength(0)
    })

    it.runIf(process.env.SHADOW_TEST_OBJECT_STORE === '1')(
      'serves only verified gallery images linked from visible products',
      async () => {
        const dispose = await messageBucket()
        try {
          const { default: sharp } = await import('sharp')
          const pictures = '/shops/' + shop + '/images'
          const files = '/shops/' + shop + '/files'
          const pixels = await sharp({
            create: { width: 60, height: 40, channels: 3, background: '#ee6600' },
          })
            .png()
            .withExif({ IFD0: { Artist: 'confidential' } })
            .toBuffer()
          const send = (
            file: BlobPart,
            idempotencyKey = randomUUID(),
            actor = seller,
            destination = pictures,
          ) => {
            const data = new FormData()
            data.set('message', JSON.stringify({ idempotencyKey }))
            data.set('file', new File([file], 'image.png', { type: 'image/png' }))
            return actor.request(destination, 'POST', data)
          }
          const raw = new Uint8Array(pixels)
          await json(send(raw, randomUUID(), peer), 403)
          await json(send('<svg/>'), 415)
          const key = randomUUID()
          const hero = await json(send(raw, key), 201)
          expect(await json(send(raw, key), 201)).toEqual(hero)
          expect(hero.url).toBe('/api/v1/business' + pictures + '/' + hero.id)
          await json(send(raw, key, seller, files), 409)
          const privateFile = await json(send(raw, randomUUID(), seller, files), 201)
          expect((await json(seller.request(files + '?purpose=image'))).items[0].id).toBe(hero.id)
          expect(
            (await json(seller.request(files))).items.some(
              (row: { id: string }) => row.id === hero.id,
            ),
          ).toBe(false)
          await json(seller.request(pictures + '/' + privateFile.id), 404)
          const view = pictures + '/' + hero.id
          await json(seller.request('/me/shop', 'POST', { visibility: 'public' }))
          const post = (url: string) =>
            json(
              seller.request(catalog(), 'POST', { ...draft(), media: [{ url }] }),
              url === hero.url ? 201 : 400,
            )
          await post('/api/v1/business' + pictures + '/' + privateFile.id)
          const item = await post(hero.url)
          const manager = await seller.request(view)
          expect(manager.headers.get('content-type')).toBe('image/webp')
          await manager.arrayBuffer()
          await json(buyer.request(view), 404)
          await json(seller.request(files + '/' + hero.id, 'DELETE'), 409)
          await update(item.id, { status: 'active', globalPublic: true })
          const res = await buyer.request(view)
          expect(res.headers.get('content-disposition')).toBe('inline')
          const checked = await sharp(Buffer.from(await res.arrayBuffer())).metadata()
          expect(checked).toMatchObject({ format: 'webp', width: 60, height: 40 })
          expect(checked.exif).toBeUndefined()
          await update(item.id, { status: 'draft' })
          await json(buyer.request(view), 404)
          await update(item.id, { media: [] })
          await json(seller.request(files + '/' + hero.id, 'DELETE'))
          await json(seller.request(view), 404)
        } finally {
          await dispose()
        }
      },
    )
    it.runIf(process.env.SHADOW_TEST_OBJECT_STORE === '1')(
      'delivers private shop uploads only to the active buyer, retaining the purchased version',
      async () => {
        const dispose = await messageBucket()
        try {
          const files = '/shops/' + shop + '/files'
          const key = randomUUID()
          const upload = (text: string, idempotencyKey = key, member = seller) => {
            const data = new FormData()
            data.set('message', JSON.stringify({ idempotencyKey }))
            data.set('file', new File([text], '设计教程.txt'))
            return member.request(files, 'POST', data)
          }
          await json(upload('blocked', randomUUID(), peer), 403)
          const [first, resume] = await Promise.all([
            json(upload('first'), 201),
            json(upload('first'), 201),
          ])
          expect(first).toEqual(resume)
          expect(first).toMatchObject({ name: '设计教程.txt', size: 5 })
          expect(first.manifest).toBeUndefined()
          await json(upload('other'), 409)
          await json(peer.request(files), 403)
          expect((await json(seller.request(files))).items[0].id).toBe(first.id)
          const file = (id: string) => ({
            resourceType: 'shop_file',
            resourceId: id,
            capability: 'download',
            repeatable: false,
          })
          const tag = 'class-' + randomUUID().slice(0, 8)
          const listing = {
            ...draft(),
            entitlementConfig: file(first.id),
            status: 'active',
            tags: [tag],
            globalPublic: true,
          }
          const other = await json(peer.request('/me/shop'))
          await json(peer.request('/shops/' + other.id + '/products', 'POST', listing), 403)
          await json(seller.request('/me/shop', 'POST', { visibility: 'public' }))
          const entry = await json(seller.request(catalog(), 'POST', listing), 201)
          const market = await json(buyer.request('/discover/marketplace/products?tag=' + tag))
          expect(market.products[0]?.id).toBe(entry.id)
          expect(JSON.stringify(market)).not.toContain('设计教程.txt')
          const checkout = { expectedAmount: 100, idempotencyKey: randomUUID() }
          const buy = () =>
            json(buyer.request(catalog() + '/' + entry.id + '/purchase', 'POST', checkout), 201)
          const start = await wallet(buyer)
          const sale = await buy()
          expect((await buy()).order.id).toBe(sale.order.id)
          expect(await wallet(buyer)).toBe(start - 100)
          const owned = await json(buyer.request('/entitlements/' + sale.entitlement.id))
          expect(owned.paidFile.name).toBe(first.name)
          expect(owned.usable).toBe(true)
          expect(sale.primaryAction).toBe('open_content')
          const preview = await json(
            buyer.request('/commerce/offers/' + entry.defaultOfferId + '/checkout-preview'),
          )
          expect(preview.viewerState).toBe('active')
          expect(preview.primaryAction).toBe('open_content')
          expect(preview.paidFile).toBeNull()
          const mine = await json(buyer.request('/entitlements'))
          expect(mine.find((item: { id: string }) => item.id === owned.id)?.paidFile.name).toBe(
            first.name,
          )
          const target = '/entitlements/' + sale.entitlement.id + '/download'
          await json(peer.request(target), 404)
          const second = await json(upload('second', randomUUID()), 201)
          await update(entry.id, { entitlementConfig: file(second.id) })
          const download = await buyer.request(target)
          expect(download.headers.get('content-disposition')).toMatch(/^attachment/)
          expect(await download.text()).toBe('first')
          await json(seller.request(files + '/' + first.id, 'DELETE'), 409)
          await json(seller.request(files + '/' + second.id, 'DELETE'), 409)
          const unused = await json(upload('spare', randomUUID()), 201)
          await json(seller.request(files + '/' + unused.id, 'DELETE'))
          await json(
            seller.request('/shops/' + shop + '/orders/' + sale.order.id + '/status', 'PUT', {
              status: 'refunded',
            }),
          )
          await json(buyer.request(target), 403)
          expect(await wallet(buyer)).toBe(start)
        } finally {
          await dispose()
        }
      },
    )
    it.runIf(process.env.SHADOW_TEST_OBJECT_STORE === '1')(
      'quotes and delivers the file of the selected SKU in direct and basket purchases',
      async () => {
        const dispose = await messageBucket()
        try {
          const files = '/shops/' + shop + '/files'
          const upload = async (text: string) => {
            const data = new FormData()
            data.set('message', JSON.stringify({ idempotencyKey: randomUUID() }))
            data.set('file', new File([text], text + '.txt'))
            return (await json(seller.request(files, 'POST', data), 201)).id as string
          }
          const base = await upload('base')
          const full = await upload('full')
          const replacement = await upload('new')
          const config = (resourceId: string, skuCode = 'extra') => ({
            resourceType: 'shop_file',
            resourceId: base,
            capability: 'download',
            repeatable: false,
            skuFiles: [{ skuCode, resourceId, privilegeDescription: 'Bonus animation frames' }],
          })
          const skus = [
            { price: 120, stock: 2, specValues: ['Basic'] },
            { price: 198, stock: 2, specValues: ['Deluxe'], skuCode: 'extra' },
          ]
          const listing = {
            ...draft(),
            basePrice: 120,
            status: 'active',
            specNames: ['Edition'],
            skus,
            entitlementConfig: config(full),
            globalPublic: true,
          }
          await json(seller.request('/me/shop', 'POST', { visibility: 'public' }))
          const save = (fields: Record<string, unknown>, status: number) =>
            json(
              seller.request(catalog(), 'POST', {
                ...listing,
                ...fields,
                idempotencyKey: randomUUID(),
              }),
              status,
            )
          await save({ entitlementConfig: config(full, 'absent') }, 400)
          await save({ skus: skus.map((s) => ({ ...s, skuCode: 'extra' })) }, 400)
          await save({ entitlementConfig: config(randomUUID()) }, 403)
          const other = await json(peer.request('/me/shop'))
          await json(peer.request('/shops/' + other.id + '/products', 'POST', listing), 403)
          const entry = await save({}, 201)
          await json(seller.request(files + '/' + full, 'DELETE'), 409)
          const fresh = await product(entry.id)
          const edition = (price: number) =>
            fresh.skus.find((s: { price: number }) => s.price === price).id as string
          const quote = (price: number) =>
            json(
              buyer.request(
                '/commerce/offers/' +
                  entry.defaultOfferId +
                  '/checkout-preview?skuId=' +
                  edition(price),
              ),
            )
          expect((await quote(120)).entitlement.resourceId).toBe(base)
          expect((await quote(198)).entitlement.resourceId).toBe(full)
          const target = catalog() + '/' + entry.id + '/purchase'
          const expected = {
            skuId: edition(198),
            expectedAmount: 198,
            expectedFileId: full,
            idempotencyKey: randomUUID(),
          }
          const before = await wallet(buyer)
          await json(buyer.request(target, 'POST', { ...expected, expectedFileId: base }), 409)
          await json(buyer.request(target, 'POST', { ...expected, expectedAmount: 120 }), 409)
          expect(await wallet(buyer)).toBe(before)
          const sale = await json(buyer.request(target, 'POST', expected), 201)
          expect(sale.entitlement.resourceId).toBe(full)
          expect(await wallet(buyer)).toBe(before - 198)
          const path = '/entitlements/' + sale.entitlement.id + '/download'
          expect(await (await buyer.request(path)).text()).toBe('full')
          await json(peer.request(path), 404)
          await update(entry.id, { entitlementConfig: config(replacement) })
          expect((await quote(198)).entitlement.resourceId).toBe(replacement)
          expect((await json(buyer.request(target, 'POST', expected), 201)).order.id).toBe(
            sale.order.id,
          )
          expect(await (await buyer.request(path)).text()).toBe('full')
          const balance = await wallet(peer)
          await json(
            peer.request(target, 'POST', { ...expected, idempotencyKey: randomUUID() }),
            409,
          )
          expect(await wallet(peer)).toBe(balance)
          const storeOrders = '/shops/' + shop + '/orders'
          const basket = await json(
            peer.request(storeOrders, 'POST', {
              items: [{ productId: entry.id, skuId: edition(198), quantity: 1 }],
              expectedAmount: 198,
              idempotencyKey: randomUUID(),
            }),
            201,
          )
          const owned = await json(peer.request('/entitlements'))
          const right = owned.find((r: { orderId: string }) => r.orderId === basket.id)
          expect(right.resourceId).toBe(replacement)
          const otherPath = '/entitlements/' + right.id + '/download'
          expect(await (await peer.request(otherPath)).text()).toBe('new')
          await json(
            seller.request(storeOrders + '/' + sale.order.id + '/status', 'PUT', {
              status: 'refunded',
            }),
          )
          await json(buyer.request(path), 403)
          expect(await wallet(buyer)).toBe(before)
          expect(await (await peer.request(otherPath)).text()).toBe('new')
          const basic = await json(
            buyer.request(target, 'POST', {
              skuId: edition(120),
              expectedFileId: base,
              expectedAmount: 120,
              idempotencyKey: randomUUID(),
            }),
            201,
          )
          expect(
            await (
              await buyer.request('/entitlements/' + basic.entitlement.id + '/download')
            ).text(),
          ).toBe('base')
        } finally {
          await dispose()
        }
      },
    )
  },
)

// An explicitly supplied, built Hub enables the cross-repository browser check.
// Keep the normal server suite independent of a creative checkout and Chromium.
if (process.env.SHADOW_TEST_MARKET_BROWSER && process.env.DATABASE_URL) {
  it('completes a file purchase in the Hub and revokes delivery on refund', async () => {
    const { checkMarketBrowser } = await import('./fixtures/market-browser.mjs')
    const fixture = businessFixture()
    const cleanup = await messageBucket()
    const ids: string[] = []
    async function createPerson() {
      const person = await fixture.account()
      ids.push(person.id)
      return person
    }
    try {
      const seller = await createPerson()
      const buyer = await createPerson()
      await fixture.container
        .resolve('ledgerService')
        .credit({ userId: buyer.id, type: 'topup', amount: 800 })
      await checkMarketBrowser(
        process.env.SHADOW_TEST_MARKET_BROWSER,
        fixture.app,
        origin,
        seller,
        buyer,
      )
    } finally {
      try {
        if (ids.length) await db.delete(users).where(inArray(users.id, ids))
      } finally {
        await cleanup()
      }
    }
  }, 120_000)
}
