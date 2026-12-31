import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { ShadowPlatformClient } from '../../../packages/sdk/dist/index.js'

// The SDK keeps the same single account cookie on the two service origins.
// Only synthetic accounts, projects and objects are created by this fixture.
function clientSession(origin, initial = '') {
  let cookie = initial
  const client = new ShadowPlatformClient(origin, async (url, options) => {
    const headers = new Headers(options.headers)
    if (cookie) headers.set('cookie', cookie)
    if (new URL(url).origin !== origin) throw Error('unexpected request')
    const res = await fetch(url, { ...options, headers, signal: AbortSignal.timeout(15000) })
    const next = res.headers.get('set-cookie')
    if (next) cookie = next.split(';')[0]
    return res
  })
  return { client, session: () => cookie }
}

async function verifyCommerce(admin, seller, buyer, other, channelId) {
  const shop = await seller.api.myShop()
  const otherShop = await other.api.myShop()
  const userId = buyer.id
  const initial = (await buyer.api.getWallet()).balance
  const load = {
    userId,
    delta: 600,
    reason: 'Isolated package verification',
    idempotencyKey: randomUUID(),
  }
  const credit = await admin.adjustWallet(load)
  assert.equal(credit.id, (await admin.adjustWallet(load)).id)
  assert.equal(credit.balanceAfter, initial + 600)
  const points = { ...load, delta: 25, idempotencyKey: randomUUID() }
  await admin.adjustPoints(points)
  assert.equal((await buyer.api.points()).balance, 25)
  for (const [resourceType, capability] of [
    ['plugin', 'install'],
    ['template', 'use'],
  ]) {
    const resource = { resourceType, capability, resourceId: randomUUID() }
    const product = await seller.api.createProduct(shop.id, {
      name: 'Private ' + resourceType,
      slug: randomUUID(),
      type: 'entitlement',
      status: 'active',
      basePrice: 120,
      entitlementConfig: resource,
      idempotencyKey: randomUUID(),
    })
    const access = (who = buyer, issuer = shop.id) =>
      who.api.checkAccess({ ...resource, shopId: issuer })
    assert.equal((await access()).allowed, false)
    const order = { expectedAmount: 120, idempotencyKey: randomUUID() }
    const fromChat = resourceType === 'template'
    let submit = (body) => buyer.api.buyOffer(product.defaultOfferId, body)
    if (fromChat) {
      const offers = await seller.api.commerceCards({ channelId, keyword: product.name })
      const choice = offers.items.find((item) => item.offerId === product.defaultOfferId)
      assert.equal(choice?.snapshot.price, order.expectedAmount)
      const message = await seller.api.send(channelId, {
        clientId: randomUUID(),
        content: 'Template',
        metadata: { cards: [{ kind: 'offer', offerId: choice.offerId }] },
      })
      const card = message.metadata.cards[0]
      assert.equal(card.offerId, choice.offerId)
      submit = (body) => buyer.api.buyMessageCard(message.id, card.id, body)
      await assert.rejects(other.api.buyMessageCard(message.id, card.id, order), { status: 404 })
    }
    await assert.rejects(submit({ idempotencyKey: order.idempotencyKey }), { status: 400 })
    await assert.rejects(submit({ ...order, expectedAmount: 119 }), { status: 409 })
    assert.equal((await buyer.api.getWallet()).balance, initial + 600)
    const purchase = await submit(order)
    assert.equal((await submit(order)).order.id, purchase.order.id)
    assert.equal((await buyer.api.getWallet()).balance, initial + 480)
    assert.equal((await access()).allowed, true)
    assert.equal((await access(other)).allowed, false)
    assert.equal((await access(buyer, otherShop.id)).allowed, false)
    const review = await (fromChat ? buyer : seller).api.requestRefundReview(
      purchase.entitlement.id,
      {
        reason: 'Test item withdrawn',
      },
    )
    const approval = { approved: true, refundAmount: 120 }
    await assert.rejects(buyer.api.decideRefund(review.id, approval), { status: 403 })
    await admin.decideRefund(review.id, approval)
    assert.equal(
      (await buyer.api.refundRequests(purchase.entitlement.id)).items[0].refundAmount,
      120,
    )
    const replay = await submit(order)
    assert.equal(replay.order.status, 'refunded')
    assert.equal(replay.entitlement.status, 'revoked')
    assert.equal((await access()).allowed, false)
    assert.equal((await buyer.api.getWallet()).balance, initial + 600)
  }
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
  assert.equal(membership.isMember, true)
  assert.equal(membership.autoRenew, false)
  assert.equal((await buyer.api.getWallet()).balance, initial + 520)
  assert.equal((await buyer.api.points()).balance, 25)
  await admin.retirePlan(plan.id, { reason: 'Fixture complete' })
  console.log(
    'PASS verified issuers, direct and chat purchases, refund review, retry, membership, wallet and points',
  )
}

export async function verifyCreatorProject(app, origin, operatorCookie) {
  const clients = []
  const member = async (name) => {
    const { client, session } = clientSession(origin)
    const { user } = await client.signUp({
      name,
      password: randomUUID(),
      email: randomUUID() + '@example.test',
    })
    const creative = async (path, expected = 200, body, method = body ? 'POST' : 'GET') => {
      const res = await app.inject({
        url: path,
        method,
        headers: {
          host: new URL(origin).host,
          cookie: session(),
          origin,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        payload: body,
      })
      if (res.statusCode !== expected)
        throw Error(method + ' ' + path + ' expected ' + expected + ' got ' + res.statusCode)
      if (res.body) return res.json()
    }
    const person = { id: user.id, client, creative, api: client.business }
    clients.push(person)
    return person
  }
  const alice = await member('Project owner')
  const bob = await member('Reviewer')
  const eve = await member('Outsider')
  const originator = await bob.client.creator(alice.id)
  assert.equal(originator.id, alice.id)
  const author = await bob.client.creatorByHandle(originator.handle)
  assert.equal(author.id, alice.id)
  const fr = await bob.api.requestFriend({ userId: author.id })
  assert(
    (await alice.client.listNotifications()).items.some(
      (n) => n.kind === 'friend.requested' && n.target.requestId === fr.id,
    ),
  )
  await alice.api.acceptFriend(fr.id)
  console.log('PASS profile, UUID contact, request notification, acceptance')
  const dm = await bob.api.openDirect({ userId: alice.id })
  const file = new File([new Uint8Array([0, 42, 128, 255])], 'sample.bin', {
    type: 'application/octet-stream',
  })
  const msg = await bob.api.sendAttachment(
    dm.id,
    { clientId: randomUUID(), content: 'Work sample' },
    file,
  )
  const att = msg.attachments[0].id
  assert.deepEqual(
    [
      ...new Uint8Array(
        await (await alice.api.downloadAttachment(dm.id, msg.id, att)).arrayBuffer(),
      ),
    ],
    [0, 42, 128, 255],
  )
  await assert.rejects(eve.api.downloadAttachment(dm.id, msg.id, att), { status: 404 })
  console.log('PASS direct message binary roundtrip and private attachment')
  const root = '/api/v1/studio/projects'
  const space = await alice.creative('/api/v1/spaces', 200, {
    name: 'Editorial',
    slug: 'edit-' + randomUUID(),
  })
  const createProject = (spaceId) =>
    alice.creative(root, 201, {
      clientId: randomUUID(),
      name: 'Private cut',
      ...(spaceId ? { spaceId } : {}),
    })
  for (const spaceId of [undefined, space.id]) {
    const project = await createProject(spaceId)
    const sibling = await createProject(spaceId)
    const id = project.id
    const url = root + '/' + id
    const list = async () => (await bob.creative(root)).map((p) => p.id)
    assert(!(await list()).includes(id))
    const payload = { userId: bob.id, projectId: id, clientId: randomUUID() }
    const offer = await alice.api.inviteToProject(payload)
    assert(
      (await bob.client.listNotifications()).items.some(
        (n) => n.kind === 'project.invited' && n.target.invitationId === offer.id,
      ),
    )
    assert.equal((await bob.api.projectInvitations()).items[0].id, offer.id)
    await bob.creative(url, 404)
    await assert.rejects(bob.client.listProjectChannels(id), { status: 404 })
    await assert.rejects(eve.api.decideProjectInvitation(offer.id, { action: 'accept' }), {
      status: 404,
    })
    const accepted = await bob.api.decideProjectInvitation(offer.id, { action: 'accept' })
    assert.equal(accepted.status, 'accepted')
    assert(
      (await alice.client.listNotifications()).items.some(
        (n) => n.kind === 'project.accepted' && n.target.projectId === id,
      ),
    )
    assert((await list()).includes(id))
    assert(!(await list()).includes(sibling.id))
    assert.equal((await bob.creative(url)).id, id)
    await bob.creative(
      url,
      403,
      { name: 'Denied', expectedRevision: project.revision, clientId: randomUUID() },
      'PATCH',
    )
    assert.equal((await alice.creative(url)).name, project.name)
    await bob.creative(root + '/' + sibling.id, 404)
    await eve.creative(url, 404)
    const rooms = await bob.client.listProjectChannels(id)
    assert.equal(rooms.canManage, false)
    const channel = rooms.defaultChannelId
    const entry = await bob.client.sendProjectChannelMessage(id, channel, {
      clientId: randomUUID(),
      content: 'My review',
      mentionUserIds: [alice.id],
    })
    assert(
      (await alice.client.projectChannelMessages(id, channel)).items.some((m) => m.id === entry.id),
    )
    const attachment = await alice.client.sendProjectChannelAttachment(
      id,
      channel,
      { clientId: randomUUID() },
      file,
    )
    const readFile = () =>
      bob.client.downloadProjectChannelAttachment(
        id,
        channel,
        attachment.id,
        attachment.attachments[0].id,
      )
    assert.deepEqual([...new Uint8Array(await (await readFile()).arrayBuffer())], [0, 42, 128, 255])
    await alice.api.decideProjectInvitation(offer.id, { action: 'revoke' })
    assert(!(await list()).includes(id))
    await bob.creative(url, 404)
    await assert.rejects(bob.client.projectChannelMessages(id, channel), { status: 404 })
    await assert.rejects(readFile(), { status: 404 })
    console.log(
      'PASS',
      spaceId ? 'Space' : 'Personal',
      'project invitation, scope, channels, project attachment, revocation',
    )
  }
  await verifyCommerce(
    clientSession(origin, operatorCookie).client.business,
    alice,
    bob,
    eve,
    dm.id,
  )
  for (const { client, creative } of clients) {
    await client.signOut()
    await creative(root, 401)
  }
  console.log('PASS sign-out')
}
