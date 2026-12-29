import { randomUUID } from 'node:crypto'
import { asValue } from 'awilix'
import { inArray } from 'drizzle-orm'
import { afterAll, beforeAll, expect, vi } from 'vitest'
import { createApp } from '../../src/bootstrap/application'
import { createAppContainer } from '../../src/bootstrap/services'
import { db } from '../../src/db'
import { users, wallets } from '../../src/db/schema'

// Use the mounted HTTP service and real device credentials in every scenario.
// A failed test must never fall through to a developer database.
export function rentalFixture() {
  const ids: string[] = []
  const container = createAppContainer(db)
  const emit = vi.fn()
  const to = vi.fn(() => ({ emit }))
  container.register({ io: asValue({ to }) })
  const app = createApp(container)
  const req = (
    method: string,
    path: string,
    options: { token?: string; body?: unknown; query?: Record<string, string> } = {},
  ) => {
    const headers = new Headers()
    if (options.token) headers.set('authorization', 'Bearer ' + options.token)
    if (options.body !== undefined) headers.set('content-type', 'application/json')
    return app.request(path + (options.query ? '?' + new URLSearchParams(options.query) : ''), {
      method,
      headers,
      body: JSON.stringify(options.body),
    })
  }
  const send = async (
    token: string,
    path: string,
    method = 'GET',
    body?: unknown,
    status = 200,
  ) => {
    const response = await req(method, path, { token, body })
    const data = await response.json()
    expect(response.status, method + ' ' + path + ' ' + JSON.stringify(data).slice(0, 300)).toBe(
      status,
    )
    return data
  }
  const account = async () => {
    const username = 'r' + randomUUID().slice(0, 12)
    const row = await container
      .resolve('userDao')
      .create({ username, email: username + '@example.invalid', passwordHash: 'test-only' })
    ids.push(row!.id)
    const token = (await container.resolve('accountCredentials').createSessionTokens(row!))
      .accessToken
    return { id: row!.id, token }
  }
  const persons = {
    owner: { id: '', token: '' },
    tenant: { id: '', token: '' },
    other: { id: '', token: '' },
  }
  const bot = { id: '', botId: '' }
  beforeAll(async () => {
    if (!process.env.DATABASE_URL) throw Error('DATABASE_URL required for rental tests')
    for (const key of ['owner', 'tenant', 'other'] as const) persons[key] = await account()
    await container
      .resolve('ledgerService')
      .credit({ userId: persons.tenant.id, amount: 50000, type: 'topup', note: 'Test balance' })
    const dao = container.resolve('agentDao')
    const user = await dao.createBotUser({
      username: 'bt' + randomUUID().slice(0, 12),
      displayName: 'Test Bot',
    })
    ids.push(user!.id)
    bot.id = user!.id
    const agent = await dao.create({
      userId: bot.id,
      ownerId: persons.owner.id,
      kernelType: 'docker',
      config: { botMode: 'shareable' },
    })
    bot.botId = agent!.id
    await dao.updateStatus(bot.botId, 'running')
    await dao.updateHeartbeat(bot.botId)
  })
  afterAll(async () => {
    if (!ids.length) return
    await db.delete(wallets).where(inArray(wallets.userId, ids))
    await db.delete(users).where(inArray(users.id, ids))
  })
  return { container, req, send, persons, bot, to, emit }
}
