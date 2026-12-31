import { randomUUID } from 'node:crypto'
import { and, eq, inArray } from 'drizzle-orm'
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { createApp } from '../src/bootstrap/application'
import { db } from '../src/db'
import { users, inviteCodes, wallets, walletTransactions, servers } from '../src/db/schema'
import { userRewardLogs, userTaskClaims } from '../src/db/schema/task-center'
import { businessFixture } from './fixtures/business'

describe.runIf(process.env.DATABASE_URL)('Registration, membership and campaign ledger', () => {
  beforeEach(() => {
    vi.stubEnv('SHADOW_SIGNUP_REWARDS', '1')
  })
  afterEach(() => vi.unstubAllEnvs())
  const { account, call, container } = businessFixture()
  const classic = createApp(container)
  const people: string[] = []
  const emails: string[] = []
  const post = (path: string, body: object) =>
    classic.request('/api/auth/' + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  const fresh = () => {
    const email = randomUUID() + '@example.test'
    emails.push(email)
    return { email, password: randomUUID() }
  }
  async function owner(count = 1) {
    vi.stubEnv('SHADOW_SIGNUP_REWARDS', '0')
    const inviter = await account()
    vi.stubEnv('SHADOW_SIGNUP_REWARDS', '1')
    people.push(inviter.id)
    await db.update(users).set({ isAdmin: true }).where(eq(users.id, inviter.id))
    const resp = await inviter.request('/invite-codes', 'POST', { count })
    expect(resp.status).toBe(201)
    const codes = await resp.json()
    return { inviter, codes }
  }
  const oneWallet = async (id: string) =>
    (await db.select().from(wallets).where(eq(wallets.userId, id)))[0]
  afterEach(async () => {
    if (emails.length) await db.delete(users).where(inArray(users.email, emails.splice(0)))
    if (people.length) await db.delete(users).where(inArray(users.id, people.splice(0)))
  })
  it('issues, lists and retires only your own unredeemed grants', async () => {
    const { inviter, codes } = await owner(2)
    const peer = await account()
    people.push(peer.id)
    expect((await peer.request('/invite-codes', 'POST', { count: 1 })).status).toBe(403)
    expect((await inviter.request('/invite-codes', 'POST', { count: 1.5 })).status).toBe(400)
    const path = '/invite-codes/' + codes[0].id
    expect(await (await inviter.request('/invite-codes?limit=1')).json()).toHaveLength(1)
    expect((await peer.request(path + '/deactivate', 'PATCH')).status).toBe(404)
    expect((await peer.request(path, 'DELETE')).status).toBe(404)
    expect(await (await inviter.request(path + '/deactivate', 'PATCH')).json()).toMatchObject({
      isActive: false,
    })
    expect((await inviter.request(path, 'DELETE')).status).toBe(200)
    expect((await inviter.request(path, 'DELETE')).status).toBe(404)
    expect((await inviter.request('/tasks/rewards?offset=-1')).status).toBe(400)
    expect((await peer.request('/tasks/invite_signup/claim', 'POST')).status).toBe(400)
  })
  it('keeps membership when a code is redeemed after registration, without signup rewards on login', async () => {
    const {
      inviter,
      codes: [code],
    } = await owner()
    const input = fresh()
    const peer = await call('', '/api/auth/sign-up/email', 'POST', {
      ...input,
      name: 'Already here',
    })
    const cookie = peer.headers.get('set-cookie')!.split(';')[0]!
    expect(
      (await call(cookie, '/membership/redeem-invite', 'POST', { code: code.code })).status,
    ).toBe(200)
    expect((await inviter.request('/invite-codes/' + code.id, 'DELETE')).status).toBe(409)
    expect(
      (await inviter.request('/invite-codes/' + code.id + '/deactivate', 'PATCH')).status,
    ).toBe(409)
    expect(await (await call(cookie, '/membership/me')).json()).toMatchObject({ source: 'invite' })
    expect((await post('login', input)).status).toBe(200)
    expect(await (await inviter.request('/tasks/referral-summary')).json()).toMatchObject({
      successfulInvites: 0,
      totalInviteRewards: 0,
    })
    expect(await (await call(cookie, '/tasks/rewards')).json()).toEqual([
      expect.objectContaining({ rewardKey: 'welcome_signup', amount: 1000 }),
    ])
  })
  it('rolls back a failed credit, then lets only one concurrent registration consume the invite', async () => {
    const {
      inviter,
      codes: [code],
    } = await owner()
    const attempts = [fresh(), fresh()]
    await db.insert(wallets).values({ userId: inviter.id, balance: 2147483647 })
    const signup = (input: ReturnType<typeof fresh>) =>
      post('register', { ...input, inviteCode: code.code.toLowerCase() })
    expect((await signup(attempts[0]!)).status).toBe(409)
    expect(await db.select().from(users).where(inArray(users.email, emails))).toHaveLength(0)
    expect(
      (await db.select().from(inviteCodes).where(eq(inviteCodes.id, code.id)))[0],
    ).toMatchObject({ isActive: true, usedBy: null })
    expect(await (await inviter.request('/tasks/rewards')).json()).toEqual([])
    await db.update(wallets).set({ balance: 0 }).where(eq(wallets.userId, inviter.id))
    const results = await Promise.all(attempts.map(signup))
    expect(results.map((r) => r.status).sort()).toEqual([201, 400])
    const successful = attempts[results.findIndex((r) => r.ok)]!
    const people = await db.select().from(users).where(inArray(users.email, emails))
    expect(people).toHaveLength(1)
    const peer = people[0]!
    expect(peer.email).toBe(successful.email)
    expect(await db.select().from(servers).where(eq(servers.ownerId, peer.id))).toHaveLength(1)
    expect((await post('login', successful)).status).toBe(200)
    const other = await call('', '/api/auth/sign-in/email', 'POST', successful)
    const cookie = other.headers.get('set-cookie')!.split(';')[0]!
    expect(await (await call(cookie, '/membership/me')).json()).toMatchObject({ source: 'invite' })
    expect(await (await inviter.request('/tasks/referral-summary')).json()).toMatchObject({
      successfulInvites: 1,
      totalInviteRewards: 500,
    })
    expect((await oneWallet(inviter.id))!.balance).toBe(500)
    expect((await oneWallet(peer.id))!.balance).toBe(1500)
    expect(
      (await (await call(cookie, '/tasks/rewards')).json())
        .map((r: { rewardKey: string }) => r.rewardKey)
        .sort(),
    ).toEqual(['invited_signup', 'welcome_signup'])
    expect((await (await inviter.request('/invite-codes')).json())[0].usedByUser.id).toBe(peer.id)
  })
  it('posts one task grant across retries and recovers an unpaid historical claim', async () => {
    const input = fresh()
    expect((await post('register', input)).status).toBe(201)
    const peer = await call('', '/api/auth/sign-in/email', 'POST', input)
    const cookie = peer.headers.get('set-cookie')!.split(';')[0]!
    const id = (await peer.json()).user.id
    const claim = (key = 'create_server') => call(cookie, '/tasks/' + key + '/claim', 'POST')
    const center = async () => (await call(cookie, '/tasks')).json()
    expect((await center()).wallet.balance).toBe(1000)
    await db.update(wallets).set({ balance: 2147483647 }).where(eq(wallets.userId, id))
    expect((await claim('invalid!')).status).toBe(400)
    const failed = await claim()
    expect(failed.status).toBe(409)
    expect((await failed.json()).code).toBe('WALLET_BALANCE_LIMIT')
    expect(
      await db.select().from(userTaskClaims).where(eq(userTaskClaims.userId, id)),
    ).toHaveLength(0)
    await db.update(wallets).set({ balance: 1000 }).where(eq(wallets.userId, id))
    expect((await Promise.all([claim(), claim()])).map((r) => r.status).sort()).toEqual([200, 409])
    expect((await claim('first_message')).status).toBe(400)
    await db
      .insert(userTaskClaims)
      .values({ userId: id, taskKey: 'first_message', rewardAmount: 75 })
    expect(
      (await center()).tasks.find((t: { key: string }) => t.key === 'first_message'),
    ).toMatchObject({ claimable: true })
    expect(
      (await Promise.all([claim('first_message'), claim('first_message')]))
        .map((r) => r.status)
        .sort(),
    ).toEqual([200, 409])
    const wallet = (await oneWallet(id))!
    expect(wallet.balance).toBe(1275)
    expect(
      await db
        .select()
        .from(walletTransactions)
        .where(
          and(
            eq(walletTransactions.walletId, wallet.id),
            eq(walletTransactions.referenceType, 'task_reward'),
          ),
        ),
    ).toHaveLength(3)
    expect(
      await db.select().from(userRewardLogs).where(eq(userRewardLogs.userId, id)),
    ).toHaveLength(3)
  })
})
