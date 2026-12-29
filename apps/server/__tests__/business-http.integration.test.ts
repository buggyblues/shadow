import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { serve } from '@hono/node-server'
import { ShadowPlatformClient, watchConversation } from '@shadowob/sdk'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import contract from '../../../packages/contracts/account-business.v1.json' with { type: 'json' }
import { accountLoopback } from '../../../packages/sdk/__tests__/account-loopback'
import { startRealtime } from '../src/bootstrap/realtime'
import { db } from '../src/db'
import { users } from '../src/db/schema'
import { accountSite } from '../src/middleware/platform-account'
import { businessFixture } from './fixtures/business'
import { verifyBusinessReply } from './fixtures/business-contract'
import { messageBucket } from './fixtures/message-bucket'

describe.runIf(process.env.DATABASE_URL)('Account SDKs over loopback HTTP', () => {
  let origin: string, fixture: ReturnType<typeof businessFixture>, http: ReturnType<typeof serve>
  let stopEvents: (() => Promise<void>) | undefined
  const filesEnabled = process.env.SHADOW_TEST_OBJECT_STORE === '1'
  let removeBucket: (() => Promise<void>) | undefined
  const accounts: string[] = []
  const checks = new Set<string>()
  const signup = async () => {
    const input = {
      name: 'Contract reader',
      email: randomUUID() + '@example.test',
      password: randomUUID(),
    }
    let cookie = ''
    const client = new ShadowPlatformClient(origin, async (url, init) => {
      expect(new URL(String(url)).origin).toBe(origin)
      const headers = new Headers(init?.headers)
      if (cookie) headers.set('cookie', cookie)
      const result = await fetch(url, { ...init, headers })
      const next = result.headers.get('set-cookie')
      if (next) cookie = next.split(';')[0]!
      const pathname = new URL(result.url).pathname
      if (result.ok && pathname.startsWith(contract.base + '/')) {
        const op = await verifyBusinessReply(init?.method ?? 'GET', pathname, result)
        checks.add(op.name)
      }
      return result
    })
    const { user } = await client.signUp(input)
    accounts.push(user.id)
    return {
      input,
      client,
      id: user.id,
      api: client.business,
      openSocket: () => accountLoopback(origin, cookie),
    }
  }
  type Member = Awaited<ReturnType<typeof signup>>
  let owner: Member, buyer: Member, operator: Member
  beforeAll(async () => {
    http = serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => fixture.app.fetch(request) })
    if (!http.listening) await once(http, 'listening')
    const address = http.address()
    if (!address || typeof address === 'string') throw Error('Failed to open loopback')
    origin = 'http://127.0.0.1:' + address.port
    if (filesEnabled) removeBucket = await messageBucket()
    fixture = businessFixture(origin)
    const site = accountSite(origin)!
    stopEvents = await startRealtime(fixture.io, fixture.container, new Map([[site.host, site]]))
    fixture.io.attach(http)
    ;[owner, buyer, operator] = await Promise.all([signup(), signup(), signup()])
    await db.update(users).set({ isAdmin: true }).where(eq(users.id, operator.id))
  })
  afterAll(async () => {
    await removeBucket?.()
    await stopEvents?.()
    if (fixture?.io) await fixture.io.close()
    else if (http) await new Promise<void>((done) => http.close(() => done()))
    for (const id of accounts) await db.delete(users).where(eq(users.id, id))
  })

  it('exercises cookie isolation and all non-parameterized GET contracts', async () => {
    const broken: string[] = []
    const redirect = 'https://sdk.example.test/oauth/callback'
    const registration = {
      name: 'Loopback reader',
      publicClient: true,
      redirectUris: [redirect],
    }
    await expect(owner.api.createOauthApp(registration)).rejects.toMatchObject({ status: 403 })
    const registered = await operator.api.createOauthApp(registration)
    const space = await buyer.api.createSpace({ name: 'Reader offers' })
    const [channel] = await buyer.api.channels(space.id)
    expect(channel).toBeDefined()
    const queries: Record<string, unknown> = {
      CardQuery: { channelId: channel!.id },
      ContactSearch: { q: 'reader' },
      MessageSearchQuery: { q: 'loopback' },
      QueryAccess: { resourceType: 'template', shopId: randomUUID(), resourceId: randomUUID() },
      UserPageQuery: { userId: buyer.id },
      WalletOwner: { userId: buyer.id },
      OAuthAuthorizationQuery: {
        response_type: 'code',
        client_id: registered.clientId,
        redirect_uri: redirect,
        scope: 'user:read',
        code_challenge: createHash('sha256')
          .update(randomBytes(48).toString('base64url'))
          .digest('base64url'),
        code_challenge_method: 'S256',
      },
    }
    for (const op of contract.operations.filter(
      (op) => op.method === 'GET' && !op.path.includes(':'),
    )) {
      const member = op.source === 'admin' ? operator : buyer
      const api = member.api as unknown as Record<string, (arg?: unknown) => Promise<unknown>>
      const query = op.query ? queries[op.query] : undefined
      try {
        const result = await api[op.name]!(query)
        if (op.name === 'oauthPrompt')
          expect(result).toMatchObject({
            appId: registered.id,
            redirectUri: redirect,
            publicClient: true,
          })
      } catch (err) {
        broken.push(op.name + ' ' + (err as Error).message.slice(0, 145))
      }
    }
    expect(broken).toEqual([])
    for (const op of contract.operations.filter(
      (op) => op.method === 'GET' && !op.path.includes(':'),
    ))
      expect(checks.has(op.name), op.name).toBe(true)
    expect((await buyer.api.account()).userId).toBe(buyer.id)
    await expect(buyer.api.statistics()).rejects.toMatchObject({
      status: 403,
      code: 'ADMIN_REQUIRED',
    })
  })

  it('uses stable IDs to connect friends and exchange messages', async () => {
    const a = await buyer.api.requestFriend({ userId: owner.id })
    expect((await owner.api.pending()).some((row) => row.friendshipId === a.id)).toBe(true)
    await owner.api.acceptFriend(a.id)
    expect((await buyer.api.friends()).some((row) => row.user.id === owner.id)).toBe(true)
    const dm = await buyer.api.openDirect({ userId: owner.id })
    const socket = buyer.openSocket()
    const first = vi.fn(),
      second = vi.fn()
    const stop = watchConversation(socket, dm.id, first)
    const release = watchConversation(socket, dm.id, second)
    let text: Awaited<ReturnType<typeof owner.api.send>>
    try {
      socket.connect()
      await vi.waitFor(() => expect(first).toHaveBeenCalledWith('ready'), { timeout: 5000 })
      text = await owner.api.send(dm.id, { content: 'New template ready' })
      await vi.waitFor(() => expect(second).toHaveBeenCalledWith('changed'), { timeout: 5000 })
      stop()
      socket.disconnect().connect()
      await vi.waitFor(
        () =>
          expect(second.mock.calls.map((args) => args[0])).toEqual([
            'ready',
            'changed',
            'disconnected',
            'ready',
          ]),
        { timeout: 5000 },
      )
      await owner.api.react(text.id, { emoji: '📍' })
      await vi.waitFor(() => expect(second).toHaveBeenCalledTimes(5))
      expect(first.mock.calls.map((args) => args[0])).toEqual(['ready', 'changed'])
    } finally {
      stop()
      release()
      socket.disconnect()
    }
    const history = await buyer.api.messages(dm.id, { limit: 5 })
    expect(history.messages[0]?.id).toBe(text.id)
    expect((await buyer.api.message(text.id)).content).toBe(text.content)
    if (filesEnabled) {
      const input = { clientId: randomUUID(), replyToId: text.id }
      const file = new File([new Uint8Array([0, 255, 3])], '草图.bin')
      const sent = await owner.api.sendAttachment(dm.id, input, file)
      const id = sent.attachments![0]!.id
      expect((await owner.api.sendAttachment(dm.id, input, file)).id).toBe(sent.id)
      const reply = await buyer.api.downloadAttachment(dm.id, sent.id, id)
      expect([...new Uint8Array(await reply.arrayBuffer())]).toEqual([0, 255, 3])
      await expect(operator.api.downloadAttachment(dm.id, sent.id, id)).rejects.toMatchObject({
        status: 404,
      })
      await owner.api.deleteMessage(sent.id)
    }
    await expect(operator.api.message(text.id)).rejects.toMatchObject({ status: 403 })
  })

  it('withdraws only authored requests and scopes blocked contacts to the current user', async () => {
    const peer = await signup()
    const proposed = await owner.api.requestFriend({ userId: peer.id })
    await expect(peer.api.cancelFriendRequest(proposed.id)).rejects.toMatchObject({ status: 404 })
    await owner.api.cancelFriendRequest(proposed.id)
    expect(await peer.api.pending()).toEqual([])
    await expect(peer.api.acceptFriend(proposed.id)).rejects.toMatchObject({ status: 404 })
    await owner.api.blockContact(peer.id)
    expect((await owner.api.blockedContacts()).items).toMatchObject([{ userId: peer.id }])
    expect((await peer.api.blockedContacts()).items).toEqual([])
    await peer.api.unblockContact(owner.id)
    await expect(peer.api.requestFriend({ userId: owner.id })).rejects.toMatchObject({
      status: 403,
    })
    await owner.api.unblockContact(peer.id)
  })

  it('uses the same Bot resource for contact discovery, access and lifecycle', async () => {
    const bot = await owner.api.createBot({
      name: 'Helper',
      username: 'bh' + randomUUID().slice(0, 11),
      botMode: 'private',
    })
    try {
      expect(bot.id).not.toBe(bot.userId)
      expect((await owner.api.friends()).find((row) => row.botId === bot.id)).toMatchObject({
        user: { id: bot.userId, isBot: true },
        source: 'owned_bot',
      })
      expect(await owner.api.getBotChatAccess(bot.id)).toEqual({ canChat: true, role: 'owner' })
      expect(await buyer.api.getBotChatAccess(bot.id)).toEqual({
        canChat: false,
        reason: 'unavailable',
      })
      await expect(owner.api.getBotChatAccess(bot.userId)).rejects.toMatchObject({ status: 404 })
      expect(
        await owner.api.updateBot(bot.id, { name: 'New name', enabled: false, avatarUrl: null }),
      ).toMatchObject({ id: bot.id, enabled: false, name: 'New name' })
      expect(await owner.api.getBot(bot.id)).toMatchObject({
        id: bot.id,
        enabled: false,
        name: 'New name',
      })
    } finally {
      await owner.api.deleteBot(bot.id)
    }
    await expect(owner.api.getBot(bot.id)).rejects.toMatchObject({ status: 404 })
  })

  it('funds, publishes, sells and verifies usable rights and a separate subscription', async () => {
    const admin = operator.api
    const userId = buyer.id
    const command = {
      userId,
      delta: 1000,
      reason: 'Local test credit',
      idempotencyKey: randomUUID(),
    }
    const credited = await admin.adjustWallet(command)
    expect((await admin.adjustWallet(command)).id).toBe(credited.id)
    await admin.adjustPoints({ ...command, delta: 55, idempotencyKey: randomUUID() })
    expect((await buyer.api.points()).balance).toBe(55)
    const shop = await owner.api.myShop()
    const resource = { resourceId: randomUUID(), resourceType: 'template', capability: 'use' }
    const item = await owner.api.createProduct(shop.id, {
      name: 'Loopback pack',
      slug: randomUUID(),
      type: 'entitlement',
      status: 'active',
      basePrice: 120,
      entitlementConfig: resource,
      idempotencyKey: randomUUID(),
    })
    const purchase = await buyer.api.buyOffer(item.defaultOfferId!, {
      idempotencyKey: randomUUID(),
      expectedAmount: 120,
    })
    expect((await buyer.api.getOrder(purchase.order.id)).totalAmount).toBe(120)
    expect((await buyer.api.listProducts(shop.id, { limit: 1 })).items[0]?.id).toBe(item.id)
    expect((await buyer.api.listOrders()).items.map((order) => order.id)).toContain(
      purchase.order.id,
    )
    const filtered = await buyer.api.listOrders({ shopId: shop.id, limit: 1 })
    expect(filtered).toMatchObject({
      items: [{ id: purchase.order.id, shopId: shop.id }],
      nextOffset: null,
    })
    expect(await buyer.api.listOrders({ shopId: shop.id, offset: 1 })).toEqual({
      items: [],
      nextOffset: null,
    })
    expect(await buyer.api.listOrders({ shopId: randomUUID() })).toEqual({
      items: [],
      nextOffset: null,
    })
    expect(await owner.api.listOrders({ shopId: shop.id })).toEqual({ items: [], nextOffset: null })
    expect(await operator.api.listOrders({ shopId: shop.id })).toEqual({
      items: [],
      nextOffset: null,
    })
    await expect(buyer.api.listOrders({ shopId: 'bad' })).rejects.toMatchObject({ status: 400 })
    await expect(buyer.api.listShopOrders(shop.id)).rejects.toMatchObject({ status: 403 })
    await expect(operator.api.getOrder(purchase.order.id)).rejects.toMatchObject({ status: 403 })
    expect((await owner.api.listShopOrders(shop.id)).items.map((order) => order.id)).toContain(
      purchase.order.id,
    )
    const review = await buyer.api.createReview(purchase.order.id, {
      productId: item.id,
      rating: 5,
      isAnonymous: true,
      content: 'As described',
    })
    const page = await owner.api.listProductReviews(item.id, { limit: 1 })
    expect(page.items).toMatchObject([{ id: review.id, authorName: '匿名用户' }])
    expect(page.items[0]).not.toHaveProperty('userId')
    expect(page.items[0]).not.toHaveProperty('orderId')
    await owner.api.replyToReview(shop.id, review.id, { reply: 'Thank you' })
    expect(await buyer.api.listOrderReviews(purchase.order.id)).toMatchObject([
      { id: review.id, reply: 'Thank you' },
    ])
    await expect(owner.api.listOrderReviews(purchase.order.id)).rejects.toMatchObject({
      status: 404,
    })
    expect((await buyer.api.checkAccess({ ...resource, shopId: shop.id })).allowed).toBe(true)
    await buyer.api.entitlement(purchase.entitlement.id)
    const plan = await admin.publishPlan({
      name: 'Test monthly',
      code: 'test-' + randomUUID(),
      priceCoins: 80,
      periodDays: 30,
      idempotencyKey: randomUUID(),
    })
    const term = await buyer.api.subscribe({
      planId: plan.id,
      method: 'wallet',
      autoRenew: true,
      expectedAmount: 80,
      idempotencyKey: randomUUID(),
    })
    await buyer.api.setRenewal(term.id, { autoRenew: false, idempotencyKey: randomUUID() })
    const membership = await buyer.api.membership()
    expect(membership.isMember).toBe(true)
    expect(membership.autoRenew).toBe(false)
    const devApp = await buyer.api.createOauthApp({
      name: 'Subscriber app',
      redirectUris: ['https://subscriber.example.test/oauth'],
      publicClient: true,
    })
    expect((await buyer.api.oauthApps()).map(({ id }) => id)).toContain(devApp.id)
    expect((await buyer.api.getWallet()).balance).toBe(credited.balanceAfter - 200)
    await admin.retirePlan(plan.id, { reason: 'test ended' })
    const purchases = await buyer.api.getWalletTransactions({
      limit: 1,
      audience: 'consumer',
      direction: 'expense',
    })
    expect(purchases.items).toHaveLength(1)
    expect(purchases.items[0]!.amount).toBeLessThan(0)
    expect(purchases.total).toBeGreaterThan(1)
    expect(purchases.nextOffset).toBe(1)
    const past = await buyer.api.getWalletTransactions({
      offset: purchases.total,
      audience: 'consumer',
      direction: 'expense',
    })
    expect(past).toEqual({ items: [], total: purchases.total, nextOffset: null })
    await buyer.api.entitlements()
    await buyer.api.subscriptions()
  })

  it.runIf(process.env.SHADOW_TEST_PYTHON === '1')(
    'round trips a purchase and a conversation between Python and TypeScript clients',
    async () => {
      const [person, seller] = await Promise.all([signup(), signup()])
      const { id: shop } = await seller.api.myShop()
      const resource = { resourceType: 'template', resourceId: randomUUID(), capability: 'use' }
      const product = await seller.api.createProduct(shop, {
        name: 'Cross SDK',
        type: 'entitlement',
        slug: randomUUID(),
        entitlementConfig: resource,
        status: 'active',
        basePrice: 72,
        idempotencyKey: randomUUID(),
      })
      const credited = await operator.api.adjustWallet({
        userId: person.id,
        delta: 300,
        reason: 'Python fixture',
        idempotencyKey: randomUUID(),
      })
      const cwd = resolve(import.meta.dirname, '../../../packages/sdk-python')
      const output = await new Promise<string>((done, reject) => {
        const child = execFile(
          'python3',
          ['-B', 'tests/account_loopback.py'],
          {
            cwd,
            timeout: 22000,
            env: { PATH: process.env.PATH, HOME: process.env.HOME, NO_PROXY: '*', PYTHONPATH: cwd },
          },
          (err, stdout) => (err ? reject(err) : done(stdout)),
        )
        child.stdin!.end(
          JSON.stringify({
            origin,
            filesEnabled,
            shop,
            product: product.id,
            resource,
            buyer: { id: person.id, ...person.input },
            seller: { id: seller.id, ...seller.input },
          }),
        )
      })
      const { orderId, channelId } = JSON.parse(output)
      expect((await person.api.getWallet()).balance).toBe(credited.balanceAfter - 83)
      expect((await seller.api.getOrder(orderId)).buyerId).toBe(person.id)
      expect((await seller.api.messages(channelId)).messages[0]?.content).toBe('Loopback purchase')
    },
  )
})
