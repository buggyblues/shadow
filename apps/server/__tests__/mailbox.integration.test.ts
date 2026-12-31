import { createApp } from '../src/bootstrap/application'
import { randomUUID } from 'node:crypto'
import { eq, inArray } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '../src/db'
import { users, walletReceipts, walletTransactions } from '../src/db/schema'
import { businessFixture } from './fixtures/business'
import { localMailbox } from './fixtures/receipt-smtp'

describe.runIf(process.env.DATABASE_URL)('Verified mailbox and durable receipt delivery', () => {
  const { container, account, call } = businessFixture()
  const ledger = container.resolve('ledgerService')
  const delivery = container.resolve('receiptsService')
  const people: string[] = []
  let smtp: Awaited<ReturnType<typeof localMailbox>>
  type Person = Awaited<ReturnType<typeof account>>
  const create = async () => {
    const buyer = await account()
    people.push(buyer.id)
    return buyer
  }
  const start = (p: Person) => p.request('/mailbox/verification', 'POST', {})
  const verify = (p: Person, code: string) => p.request('/mailbox/verify', 'POST', { code })
  const opt = (p: Person, receiptEmail: boolean) =>
    p.request('/mailbox/preferences', 'PUT', { receiptEmail })
  const receipt = (p: Person, id: string) => p.request('/wallet/receipts/' + id)
  const retry = (p: Person, id: string) =>
    p.request('/wallet/receipts/' + id + '/retry', 'POST', {})
  async function verified() {
    const buyer = await create()
    expect((await start(buyer)).status).toBe(202)
    expect((await verify(buyer, smtp.lastCode())).status).toBe(200)
    return buyer
  }
  async function post(buyer: Person) {
    const referenceId = randomUUID()
    await ledger.credit({
      userId: buyer.id,
      amount: 73,
      type: 'topup',
      referenceType: 'payment_order',
      referenceId,
      note: 'Private details stay local',
    })
    const [entry] = await db
      .select()
      .from(walletTransactions)
      .where(eq(walletTransactions.referenceId, referenceId))
    return entry!.id
  }
  beforeAll(async () => {
    smtp = await localMailbox()
  })
  afterAll(async () => {
    await smtp?.close()
    if (people.length) await db.delete(users).where(inArray(users.id, people))
  })
  it('does not deliver to arbitrary recipients and accepts a challenge exactly once', async () => {
    const [buyer, other] = await Promise.all([create(), create()])
    expect((await opt(buyer, true)).status).toBe(409)
    expect(
      (await buyer.request('/mailbox/verification', 'POST', { email: 'other@example.test' }))
        .status,
    ).toBe(400)
    const result = await start(buyer)
    expect(result.status).toBe(202)
    expect(await result.json()).toEqual({ ok: true, expiresIn: 600, retryAfter: 60 })
    const code = smtp.lastCode()
    expect((await start(buyer)).status).toBe(429)
    expect((await verify(other, code)).status).toBe(400)
    const attempts = await Promise.all([verify(buyer, code), verify(buyer, code)])
    expect(attempts.map((item) => item.status).sort()).toEqual([200, 400])
    const me = await (await buyer.request('/mailbox')).json()
    expect(me).toMatchObject({ verified: true, receiptEmail: false })
    const session = await (await call(buyer.cookie, '/api/v1/session')).json()
    expect(session.emailVerified).toBe(true)
    expect(JSON.stringify(session)).not.toContain(me.email)
    expect((await (await other.request('/mailbox')).json()).verified).toBe(false)
    const entry = await post(buyer)
    expect((await (await receipt(buyer, entry)).json()).delivery).toBe('none')
  })
  it('commits failed attempts, rejects expired codes and recovers from failed sends', async () => {
    const buyer = await create()
    smtp.reject(true)
    try {
      expect((await start(buyer)).status).toBe(502)
    } finally {
      smtp.reject(false)
    }
    expect((await start(buyer)).status).toBe(202)
    const code = smtp.lastCode()
    for (let i = 0; i < 5; i++) expect((await verify(buyer, '000000')).status).toBe(400)
    expect((await verify(buyer, code)).status).toBe(429)
    const service = container.resolve('mailboxService')
    const scope = await create()
    const { email } = await service.state(scope.id)
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      let otp = ''
      await service.issue(scope.id, email, async (code) => {
        otp = code
      })
      vi.setSystemTime(new Date(Date.now() + 601000))
      await expect(service.consume(scope.id, email, otp)).rejects.toMatchObject({
        code: 'VERIFICATION_CODE_EXPIRED',
      })
    } finally {
      vi.useRealTimers()
    }
  })
  it('claims a receipt once, observes transaction rollback and never exposes cross-user details', async () => {
    const buyer = await verified(),
      other = await create()
    expect((await opt(buyer, true)).status).toBe(200)
    await expect(
      db.transaction(async (tx) => {
        await ledger.credit(
          {
            userId: buyer.id,
            amount: 60,
            type: 'refund',
            referenceType: 'order',
            referenceId: randomUUID(),
          },
          tx,
        )
        throw new Error('rollback')
      }),
    ).rejects.toThrow('rollback')
    const entry = await post(buyer)
    expect(
      await db.select().from(walletReceipts).where(eq(walletReceipts.userId, buyer.id)),
    ).toHaveLength(1)
    expect((await receipt(other, entry)).status).toBe(404)
    expect((await retry(other, entry)).status).toBe(404)
    const count = smtp.messages.length
    await Promise.all([delivery.deliverDue(), delivery.deliverDue()])
    expect(smtp.messages).toHaveLength(count + 1)
    expect(smtp.messages.at(-1)).toContain(entry)
    expect(smtp.messages.at(-1)).not.toContain('Private details')
    expect(await (await receipt(buyer, entry)).json()).toMatchObject({
      transactionId: entry,
      delivery: 'sent',
      amount: 73,
    })
    expect((await retry(buyer, entry)).status).toBe(409)
  })
  it('invalidates queued delivery on opt-out or address replacement', async () => {
    const buyer = await verified()
    await opt(buyer, true)
    const cancelled = await post(buyer)
    await opt(buyer, false)
    await opt(buyer, true)
    const changed = await post(buyer)
    const count = smtp.messages.length
    await delivery.deliverDue(1)
    expect((await (await receipt(buyer, cancelled)).json()).delivery).toBe('skipped')
    const before = await (await buyer.request('/mailbox')).json()
    await db
      .update(users)
      .set({ email: randomUUID() + '@example.test' })
      .where(eq(users.id, buyer.id))
    await db.update(users).set({ email: before.email }).where(eq(users.id, buyer.id))
    expect(await (await buyer.request('/mailbox')).json()).toMatchObject({
      verified: false,
      receiptEmail: false,
    })
    await delivery.deliverDue()
    expect((await (await receipt(buyer, changed)).json()).delivery).toBe('skipped')
    expect(smtp.messages).toHaveLength(count)
  })
  it('recovers abandoned leases, caps retry attempts and lets the owner retry a failed receipt', async () => {
    const buyer = await verified()
    await opt(buyer, true)
    const entry = await post(buyer)
    const where = eq(walletReceipts.transactionId, entry)
    smtp.reject(true)
    try {
      await delivery.deliverDue()
      const [waiting] = await db.select().from(walletReceipts).where(where)
      expect(waiting).toMatchObject({
        state: 'pending',
        attempts: 1,
        leaseId: null,
        failureCode: 'RECEIPT_DELIVERY_FAILED',
      })
      expect(waiting!.nextAttemptAt.getTime()).toBeGreaterThan(Date.now())
      await db
        .update(walletReceipts)
        .set({ attempts: 4, state: 'sending', leaseId: randomUUID(), nextAttemptAt: new Date(0) })
        .where(where)
      await delivery.deliverDue()
      expect((await (await receipt(buyer, entry)).json()).delivery).toBe('failed')
    } finally {
      smtp.reject(false)
    }
    expect((await retry(buyer, entry)).status).toBe(202)
    expect((await retry(buyer, entry)).status).toBe(409)
    await delivery.deliverDue()
    expect((await (await receipt(buyer, entry)).json()).delivery).toBe('sent')
  })
  it('rotates recovery proofs and revokes browser and API sessions atomically', async () => {
    vi.stubEnv('PASSWORD_RESET_URL', 'https://account.example.test/reset')
    const person = await create()
    const { email } = await (await person.request('/mailbox')).json()
    const startReset = async () => {
      const response = await call('', '/api/auth/password-reset/start', 'POST', { email })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ ok: true, expiresIn: 1800 })
      const token = smtp.messages
        .at(-1)
        ?.replaceAll('=3D', '=')
        .match(/token=([\w-]{43})/)?.[1]
      expect(token).toBeTruthy()
      return token!
    }
    const old = await startReset(),
      current = await startReset()
    expect(old === current).toBe(false)
    const password = randomUUID()
    const finish = (token: string) =>
      call('', '/api/auth/password-reset/complete', 'POST', {
        token,
        newPassword: password,
        confirmPassword: password,
      })
    expect((await finish(old)).status).toBe(400)
    expect((await person.request('/account')).status).toBe(200)
    const responses = await Promise.all([finish(current), finish(current)])
    expect(responses.map((item) => item.status).sort()).toEqual([200, 400])
    expect((await person.request('/account')).status).toBe(401)
    expect((await finish(current)).status).toBe(400)
    expect((await call('', '/api/auth/sign-in/email', 'POST', { email, password })).status).toBe(
      200,
    )
  })
  it('uses the same address proof for full API email login without enabling commercial mail', async () => {
    const buyer = await create()
    const { email } = await (await buyer.request('/mailbox')).json()
    const full = createApp(container)
    const send = (path: string, data: unknown) =>
      full.request('/api/auth/email/' + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(data),
      })
    const issued = await send('start', { email, locale: 'en' })
    expect(issued.status).toBe(200)
    expect(await issued.json()).not.toHaveProperty('devCode')
    const code = smtp.lastCode()
    expect((await verify(buyer, code)).status).toBe(400)
    const attempts = await Promise.all([
      send('verify', { email, code }),
      send('verify', { email, code }),
    ])
    expect(attempts.map((r) => r.status).sort()).toEqual([200, 400])
    expect(await (await buyer.request('/mailbox')).json()).toMatchObject({
      verified: true,
      receiptEmail: false,
    })
  })
})
