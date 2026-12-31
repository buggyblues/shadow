import { randomUUID } from 'node:crypto'
import { eq, inArray } from 'drizzle-orm'
import { expect, it, vi } from 'vitest'
import { db } from '../src/db'
import { users } from '../src/db/schema'
import { businessFixture } from './fixtures/business'

it.runIf(process.env.DATABASE_URL)(
  'keeps shop conversations private across concurrent tickets, admin changes and Bot rotation',
  async () => {
    const { account, container } = businessFixture()
    const [owner, alice, bob, outsider, bot] = await Promise.all([
      account(),
      account(),
      account(),
      account(),
      account(),
    ])
    vi.stubEnv('SHADOWOB_DISABLE_RATE_LIMITS', '1')
    const response = async (promise: Promise<Response>, status = 200) => {
      const res = await promise
      const data = await res.json()
      expect(res.status, JSON.stringify(data).slice(0, 140)).toBe(status)
      return data
    }
    try {
      const { id } = await response(
        owner.request('/servers', 'POST', { name: 'Support', isPublic: true }),
        201,
      )
      const team = '/servers/' + id
      const support = team + '/shop/support'
      await response(outsider.request(support, 'POST', { message: 'No membership' }), 403)
      for (const u of [alice, bob, bot])
        await response(u.request(team + '/join-requests', 'POST', {}))
      await db.update(users).set({ isBot: true }).where(eq(users.id, bot.id))
      await container.resolve('agentDao').create({
        userId: bot.id,
        ownerId: owner.id,
        kernelType: 'test',
        config: { allowedServerIds: [id] },
      })
      const setBot = (actor: typeof owner, botUserId: string | null) =>
        actor.request(support + '/bot', 'PUT', { botUserId })
      await response(setBot(bob, bot.id), 403)
      await response(setBot(owner, bob.id), 400)
      expect((await response(setBot(owner, bot.id))).settings.supportBotUserId).toBe(bot.id)
      await response(
        alice.request(support, 'POST', { message: 'Wrong product', productId: randomUUID() }),
        404,
      )
      const fake = await response(
        bob.request(team + '/channels', 'POST', { name: 'shop-support-' + alice.id.slice(0, 8) }),
        201,
      )
      const open = (u: typeof owner, message: string) =>
        response(u.request(support, 'POST', { message }), 201)
      const [a1, a2, b] = await Promise.all([open(alice, 'A1'), open(alice, 'A2'), open(bob, 'B')])
      expect(a1.channelId).toBe(a2.channelId)
      expect(a1.channelId).not.toBe(fake.id)
      expect(a1.channelId).not.toBe(b.channelId)
      expect(a1.botUserId).toBe(bot.id)
      const room = '/channels/' + a1.channelId
      expect((await response(owner.request(room))).isPrivate).toBe(true)
      const { messages } = await response(alice.request(room + '/messages'))
      expect(messages.map((m: { content: string }) => m.content.split('\n').at(-1)).sort()).toEqual(
        ['A1', 'A2'],
      )
      for (const suffix of ['', '/access', '/messages', '/members'])
        await response(bob.request(room + suffix), 403)
      await response(bob.request(room + '/join-requests', 'POST', {}), 403)
      await response(alice.request(room + '/members', 'POST', { userId: bob.id }), 403)
      await response(owner.request(room, 'PATCH', { isPrivate: false }), 403)
      const checkBot = () => container.resolve('channelAccessService').lookup(a1.channelId, bot.id)
      expect((await checkBot()).ok).toBe(true)
      await response(setBot(owner, null))
      expect((await checkBot()).ok).toBe(false)
      await response(owner.request(team + '/members/' + bob.id, 'PATCH', { role: 'admin' }))
      await response(bob.request(room + '/messages'))
      expect((await open(alice, 'A3')).botUserId).toBeNull()
      await response(owner.request(team + '/members/' + bob.id, 'PATCH', { role: 'member' }))
      await response(bob.request(room + '/messages'), 403)
      await response(owner.request(room + '/archive', 'POST', {}))
      expect((await open(alice, 'A4')).channelId).toBe(a1.channelId)
      expect((await response(alice.request(room))).isArchived).toBe(false)
      await response(owner.request(team, 'DELETE'))
    } finally {
      vi.unstubAllEnvs()
      await db.delete(users).where(
        inArray(
          users.id,
          [owner, alice, bob, outsider, bot].map((u) => u.id),
        ),
      )
    }
  },
)
