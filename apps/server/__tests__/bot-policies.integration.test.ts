import { randomUUID } from 'node:crypto'
import { inArray } from 'drizzle-orm'
import { it, expect } from 'vitest'
import { db } from '../src/db'
import { users } from '../src/db/schema'
import { businessFixture } from './fixtures/business'

it.runIf(process.env.DATABASE_URL)(
  'shares policy inheritance, validation, atomic changes and scoped removal with the account API',
  async () => {
    const { account, container } = businessFixture()
    const owner = await account()
    const ids = [owner.id]
    const api = async (path: string, method = 'GET', body?: unknown, expected = 200) => {
      const response = await owner.request(path, method, body)
      const data = await response.json()
      expect(response.status, JSON.stringify(data).slice(0, 200)).toBe(expected)
      return data
    }
    try {
      const space = await api('/servers', 'POST', { name: 'Policies' }, 201)
      const serverId = space.id
      const root = '/servers/' + serverId
      const { id: channelId } = await api(root + '/channels', 'POST', { name: 'Bot tests' }, 201)
      const bot = await api(
        '/bots',
        'POST',
        { name: 'Bell', username: 't_' + randomUUID().slice(0, 12), allowedServerIds: [serverId] },
        201,
      )
      ids.push(bot.userId)
      await api(root + '/bots', 'POST', { botIds: [bot.id] })
      const list = '/bots/' + bot.id + '/policies'
      const target = { serverId, channelId }
      const effective = list + '/effective/' + channelId
      const update = (policies: object[], expected = 200) =>
        api(list, 'PATCH', { policies }, expected)
      await update([{ ...target, listen: true }], 403)
      await api('/channels/' + channelId + '/members', 'POST', { userId: bot.userId })
      await update([
        { serverId, mentionOnly: false, reply: false },
        { ...target, voice: { autoJoin: true } },
      ])
      expect(await api(effective)).toMatchObject({
        reply: false,
        mentionOnly: false,
        voice: { autoJoin: true },
      })
      await update([
        { serverId, reply: true },
        { ...target, listen: false, config: { keywords: ['help'] } },
      ])
      const current = await api(effective)
      expect(current).toMatchObject({
        reply: true,
        listen: false,
        mentionOnly: false,
        config: { keywords: ['help'] },
        voice: { autoJoin: true },
      })
      const remote = await container.resolve('botPolicyService').getRemoteConfig(bot.id)
      expect(
        remote.servers.find((s) => s.id === serverId)?.channels.find((c) => c.id === channelId)
          ?.policy,
      ).toMatchObject({
        reply: true,
        listen: false,
        voice: { autoJoin: true },
        config: { ownerId: owner.id, keywords: ['help'] },
      })
      await update(
        [
          { ...target, reply: false },
          { ...target, listen: true },
        ],
        400,
      )
      await update([{ ...target, config: { activeTenantIds: [owner.id] } }], 400)
      await update([{ ...target, voice: { screenshotIntervalSeconds: 2 } }], 400)
      await update(
        [
          { ...target, reply: false },
          { serverId: randomUUID(), reply: true },
        ],
        403,
      )
      expect(await api(effective)).toEqual(current)
      expect(await api(list + '?serverId=' + serverId)).toHaveLength(2)
      expect(await api(list + '?serverId=' + randomUUID())).toEqual([])
      await api(list + '/' + current.id, 'DELETE')
      expect(await api(effective)).toMatchObject({
        reply: true,
        listen: true,
        mentionOnly: false,
        voice: { autoJoin: false },
      })
      await api(list + '/' + current.id, 'DELETE', undefined, 404)
      await api(root, 'DELETE')
    } finally {
      await db.delete(users).where(inArray(users.id, ids))
    }
  },
)
