import { createApp } from '../src/bootstrap/application'
import { Hono } from 'hono'
import { createDiscoverHandler } from '../src/modules/community/routes/discover.handler'
import { randomUUID } from 'node:crypto'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '../src/db'
import {
  activeSubscriptions,
  currentAudience,
} from '../src/modules/messaging/data/conversation-audience'
import { channels, channelMembers, members, messages, users } from '../src/db/schema'
import { businessFixture } from './fixtures/business'

describe.runIf(process.env.DATABASE_URL)(
  'Space and channel membership across the account API',
  () => {
    const { account, container } = businessFixture()
    type Person = Awaited<ReturnType<typeof account>>
    let owner: Person, applicant: Person, guest: Person
    async function json(req: Promise<Response>, status = 200) {
      const res = await req
      const data = await res.json()
      expect(res.status, JSON.stringify(data).slice(0, 160)).toBe(status)
      return data
    }
    const center = async (user: Person) =>
      (await json(user.request('/api/v1/notification-center'))).items
    const create = async (isPublic = false) =>
      json(owner.request('/servers', 'POST', { name: 'Cloud ' + randomUUID(), isPublic }), 201)
    beforeAll(async () => {
      vi.stubEnv('SHADOWOB_DISABLE_RATE_LIMITS', '1')
      ;[owner, applicant, guest] = await Promise.all([account(), account(), account()])
    })
    afterAll(async () => {
      vi.unstubAllEnvs()
      if (owner) await db.delete(users).where(inArray(users.id, [owner.id, applicant.id, guest.id]))
    })
    it('keeps retired inbox history out of lookups, search, live subscriptions and channel writes', async () => {
      const space = await create(true)
      const prefix = '/servers/' + space.id + '/channels'
      const marker = 'room-' + randomUUID()
      const room = await json(owner.request(prefix, 'POST', { name: marker }), 201)
      const topic = 'shadow:buddy-inbox:' + owner.id
      const id = randomUUID()
      // Some old inboxes had public flags and retained a valid membership.
      await db.insert(channels).values({ id, serverId: space.id, name: marker + '-old', topic })
      await db.insert(channelMembers).values({ channelId: id, userId: owner.id })
      await db.insert(messages).values({ channelId: id, authorId: owner.id, content: marker })

      const dao = container.resolve('channelDao')
      expect(await dao.findById(id)).toBeNull()
      const visible = await dao.visibleChannelIds(owner.id, space.id)
      expect(visible).toContain(room.id)
      expect(visible).not.toContain(id)
      const match = await json(guest.request('/discover/search?type=channels&q=' + marker))
      expect(match).toMatchObject({ total: 1, items: [{ id: room.id }] })
      const joined = (await activeSubscriptions(db, owner.id)).map((item) => item.channelId)
      expect(joined).toContain(room.id)
      expect(joined).not.toContain(id)
      const sessions = await db.execute<{ id: string }>(
        sql`select id from platform_account_sessions where actor_id=${owner.id}`,
      )
      const ids = sessions.map((row) => row.id)
      expect((await currentAudience(db, room.id, ids)).size).toBeGreaterThan(0)
      expect((await currentAudience(db, id, ids)).size).toBe(0)
      await json(owner.request('/channels/' + id + '/messages'), 404)
      await json(owner.request('/channels/' + id, 'PATCH', { topic: null }), 404)
      await json(owner.request(prefix, 'POST', { name: 'another', topic }), 400)
      await json(owner.request('/channels/' + room.id, 'PATCH', { topic }), 400)
      await json(
        owner.request(prefix + '/positions', 'PATCH', {
          positions: [{ id, position: 1 }],
        }),
        404,
      )
      await db.update(channels).set({ isArchived: true }).where(eq(channels.id, id))
      expect(await dao.findArchivedByServerId(space.id)).toEqual([])
      expect(
        await db
          .select({ content: messages.content })
          .from(messages)
          .where(eq(messages.channelId, id)),
      ).toEqual([{ content: marker }])
      await json(owner.request('/servers/' + space.id, 'DELETE'))
    })
    it('serves the same bounded directory on both deployments without messages or invitation codes', async () => {
      const marker = 'test' + randomUUID().slice(0, 7)
      const space = await json(
        owner.request('/servers', 'POST', { name: marker, isPublic: true }),
        201,
      )
      const prefix = '/servers/' + space.id + '/channels'
      const room = async (name: string, isPrivate = false) =>
        json(owner.request(prefix, 'POST', { name: marker + name, isPrivate }), 201)
      const channel = await room('editorial')
      await room('secret', true)
      const stored = await room('archived')
      await json(owner.request('/channels/' + stored.id, 'DELETE'))
      const message = 'members-' + randomUUID()
      await json(
        owner.request('/channels/' + channel.id + '/messages', 'POST', { content: message }),
        201,
      )
      const legacy = new Hono().route('/api/discover', createDiscoverHandler(container))
      const search = '/discover/search?q=' + marker
      const results = await json(guest.request(search))
      expect(results.total).toBe(2)
      expect(results.items.map((item: { id: string }) => item.id).sort()).toEqual(
        [space.id, channel.id].sort(),
      )
      const first = await json(guest.request(search + '&limit=1'))
      const second = await json(guest.request(search + '&limit=1&offset=1'))
      expect(first.hasMore).toBe(true)
      expect(second.hasMore).toBe(false)
      expect(second.items[0].id).not.toBe(first.items[0].id)
      const firstParty = await json(guest.request('/discover/feed?q=' + marker))
      const market = await json(guest.request('/discover/business?q=' + marker))
      expect(market.communities).toContainEqual(expect.objectContaining({ id: space.id }))
      for (const mode of ['feed', 'search']) {
        const classic = await legacy.request('/api/discover/' + mode + '?q=' + marker)
        expect(classic.status).toBe(200)
        expect(await classic.json()).toEqual(firstParty)
      }
      const all = JSON.stringify([firstParty, market, results])
      expect(all).not.toContain(message)
      expect(all).not.toContain(space.inviteCode)
      expect(all).not.toMatch(/inviteCode|lastHeartbeat|invite_code/)
      expect((await legacy.request('/api/discover/feed?limit=oops')).status).toBe(400)
      expect((await legacy.request('/api/discover/feed?offset=-1')).status).toBe(400)
      expect((await guest.request('/discover/marketplace/products?scope=private')).status).toBe(400)
      await json(guest.request('/channels/' + channel.id + '/messages'), 403)
    })

    it('connects private Space and channel receipts to the inbox, chat and revocation', async () => {
      const space = await create()
      const team = '/servers/' + space.id
      expect(await json(owner.request('/servers'))).toContainEqual(
        expect.objectContaining({
          server: expect.objectContaining({ id: space.id }),
          member: expect.objectContaining({ role: 'owner' }),
        }),
      )
      expect((await json(applicant.request(team + '/access'))).requiresApproval).toBe(true)
      await json(applicant.request(team), 403)
      const request = await json(applicant.request(team + '/join-requests', 'POST', {}))
      expect(request.status).toBe('pending')
      expect(await center(owner)).toContainEqual(
        expect.objectContaining({
          kind: 'server.join_requested',
          target: expect.objectContaining({ requestId: request.requestId }),
        }),
      )
      const approve = '/servers/join-requests/' + request.requestId
      await json(guest.request(approve, 'PATCH', { status: 'approved' }), 403)
      await json(owner.request(approve, 'PATCH', { status: 'approved' }))
      await json(owner.request(approve, 'PATCH', { status: 'approved' }), 404)
      expect(await center(applicant)).toContainEqual(
        expect.objectContaining({ kind: 'server.join_approved' }),
      )
      expect(await json(applicant.request(team))).not.toHaveProperty('inviteCode')
      const [{ id: general, isMember }] = await json(applicant.request(team + '/channels'))
      expect(isMember).toBe(true)
      const privateRoom = await json(
        owner.request(team + '/channels', 'POST', { name: 'Editorial', isPrivate: true }),
        201,
      )
      const path = '/channels/' + privateRoom.id
      await json(applicant.request(path + '/messages'), 403)
      expect((await json(applicant.request(path + '/access'))).canAccess).toBe(false)
      const pending = await json(applicant.request(path + '/join-requests', 'POST', {}))
      expect(await center(owner)).toContainEqual(
        expect.objectContaining({
          kind: 'channel.join_requested',
          target: expect.objectContaining({ requestId: pending.requestId }),
        }),
      )
      const accept = '/channel-join-requests/' + pending.requestId
      await json(owner.request(accept, 'PATCH', { status: 'approved' }))
      expect((await json(applicant.request(path))).id).toBe(privateRoom.id)
      await json(
        applicant.request(path + '/messages', 'POST', { content: 'Shared after approval' }),
        201,
      )
      expect(
        (await json(owner.request(path + '/members')))
          .map((m: { userId: string }) => m.userId)
          .sort(),
      ).toEqual([owner.id, applicant.id].sort())
      expect((await json(owner.request(path, 'PATCH', { name: 'Archive' }))).name).toBe('Archive')
      await json(owner.request(path + '/archive', 'POST', {}))
      expect(await json(applicant.request(team + '/channels/archived'))).toHaveLength(1)
      expect(
        (await json(applicant.request(team + '/channels'))).map((c: { id: string }) => c.id),
      ).toEqual([general])
      await json(applicant.request(team + '/leave', 'POST', {}))
      await json(applicant.request(team + '/join', 'POST', { inviteCode: space.inviteCode }))
      expect(await json(applicant.request(team + '/channels/archived'))).toHaveLength(0)
      await json(owner.request(path + '/unarchive', 'POST', {}))
      await json(applicant.request(path + '/messages'), 403)
      await json(owner.request(path + '/members', 'POST', { userId: applicant.id }))
      await json(owner.request(path + '/members/' + applicant.id, 'DELETE'))
      const retry = await json(applicant.request(path + '/join-requests', 'POST', {}))
      expect(retry.requestId).not.toBe(pending.requestId)
      await json(owner.request(team + '/members/' + applicant.id, 'DELETE'))
      await json(applicant.request(team + '/join', 'POST', { inviteCode: space.inviteCode }))
      await json(
        owner.request('/channel-join-requests/' + retry.requestId, 'PATCH', { status: 'approved' }),
        404,
      )
      await json(applicant.request(path + '/messages'), 403)
      await json(owner.request(path, 'DELETE'))
      await json(owner.request(team, 'DELETE'))
    })

    it('never joins during a list and shows only the rooms that can be opened', async () => {
      const space = await create()
      const team = '/servers/' + space.id
      vi.stubEnv('SHADOWOB_OFFICIAL_OS_SERVER', space.id)
      const full = createApp(container)
      const user = await container.resolve('userDao').findById(guest.id)
      const { accessToken } = await container
        .resolve('accountCredentials')
        .createSessionTokens(user!)
      const call = (path: string, body?: object) =>
        full.request('/api' + path, {
          method: body ? 'POST' : 'GET',
          headers: { authorization: 'Bearer ' + accessToken, 'content-type': 'application/json' },
          ...(body ? { body: JSON.stringify(body) } : {}),
        })
      const entry = async () =>
        (await json(call('/servers'))).find(
          (r: { server: { id: string } }) => r.server.id === space.id,
        )
      const code = { inviteCode: space.inviteCode }
      expect(await entry()).toBeUndefined()
      expect((await call('/servers/_/join', code)).status).toBe(400)
      expect((await call('/friends/request', { username: user!.username })).status).toBe(400)
      expect(
        (await call('/friends/request', { userId: owner.id, username: user!.username })).status,
      ).toBe(400)
      await json(
        owner.request(team + '/channels', 'POST', { name: 'hidden', isPrivate: true }),
        201,
      )
      await json(owner.request(team + '/channels', 'POST', { name: 'open' }), 201)
      expect(await json(call(team + '/join', code))).not.toHaveProperty('inviteCode')
      expect(await json(call(team))).not.toHaveProperty('inviteCode')
      expect((await entry()).server).not.toHaveProperty('inviteCode')
      expect((await entry()).server.channelCount).toBe(2)
      await json(guest.request(team + '/leave', 'POST', {}))
      expect(await entry()).toBeUndefined()
      await json(guest.request(team + '/join', 'POST', code))
      await json(owner.request(team + '/members/' + guest.id, 'DELETE'))
      expect(await entry()).toBeUndefined()
      await json(guest.request(team), 403)
      await json(owner.request(team, 'DELETE'))
      vi.unstubAllEnvs()
      vi.stubEnv('SHADOWOB_DISABLE_RATE_LIMITS', '1')
    })

    it('binds invitations to a Space and serializes repeated invitations without extra grants', async () => {
      const a = await create(),
        b = await create(true)
      const first = '/servers/' + a.id,
        other = '/servers/' + b.id
      expect(await json(guest.request('/servers/invite/' + a.inviteCode))).toMatchObject({
        id: a.id,
      })
      await json(guest.request(other + '/join', 'POST', { inviteCode: a.inviteCode }), 404)
      const { inviteCode } = await json(owner.request(first + '/invite/regenerate', 'POST', {}))
      await json(guest.request(first + '/join', 'POST', { inviteCode: a.inviteCode }), 404)
      const statuses = await Promise.all(
        Array.from(
          { length: 6 },
          async () => (await guest.request(first + '/join', 'POST', { inviteCode })).status,
        ),
      )
      expect(statuses.sort()).toEqual([200, 409, 409, 409, 409, 409])
      const grants = await db
        .select()
        .from(members)
        .where(and(eq(members.serverId, a.id), eq(members.userId, guest.id)))
      expect(grants).toHaveLength(1)
      const publicEntry = (await json(guest.request('/servers/discover?limit=100'))).find(
        (s: { id: string }) => s.id === b.id,
      )
      expect(publicEntry).toMatchObject({ name: b.name })
      expect(await json(guest.request(other))).toMatchObject({ id: b.id, ownerId: owner.id })
      expect(publicEntry).not.toHaveProperty('inviteCode')
      expect(await json(guest.request(other + '/join-requests', 'POST', {}))).toMatchObject({
        status: 'approved',
      })
      const user = first + '/members/' + guest.id
      await json(owner.request(user, 'PATCH', { role: 'owner' }), 403)
      await json(owner.request(user, 'PATCH', {}), 400)
      await json(owner.request(user, 'PATCH', { role: 'admin', nickname: 'Moderator' }))
      expect(await json(guest.request(first + '/members'))).toContainEqual(
        expect.objectContaining({ role: 'admin', nickname: 'Moderator' }),
      )
      await json(guest.request(first + '/members/' + owner.id, 'PATCH', { role: 'member' }), 403)
      await json(guest.request(first + '/members/' + owner.id, 'DELETE'), 400)
      await json(owner.request(first + '/leave', 'POST', {}), 400)
      await json(owner.request(first + '/members/' + owner.id, 'PATCH', { nickname: 'Lead' }))
      await json(owner.request(user, 'PATCH', { role: 'member' }))
      await json(guest.request(first + '/invite/regenerate', 'POST', {}), 403)
      await json(owner.request(first, 'PATCH', { isPublic: true, description: 'Updated' }))
      await json(owner.request(first, 'DELETE'))
      await json(owner.request(other, 'DELETE'))
    })
    it('limits reordering to one Space, rolls back mixed batches and never re-subscribes on GET', async () => {
      const a = await create(true),
        b = await create()
      const list = '/servers/' + a.id + '/channels'
      const [x] = await json(owner.request(list)),
        [y] = await json(owner.request('/servers/' + b.id + '/channels'))
      const positions = list + '/positions'
      await json(
        owner.request(positions, 'PATCH', {
          positions: [
            { id: x.id, position: 1 },
            { id: y.id, position: 2 },
          ],
        }),
        404,
      )
      for (const room of [x, y])
        expect((await json(owner.request('/channels/' + room.id))).position).toBe(0)
      await json(owner.request(positions, 'PATCH', { positions: [{ id: x.id, position: 7 }] }))
      const path = '/channels/' + x.id
      await json(guest.request('/servers/' + a.id + '/join-requests', 'POST', {}))
      await json(guest.request(path + '/members/' + guest.id, 'DELETE'))
      await json(guest.request(path))
      await json(guest.request(path + '/messages'))
      const joined = () =>
        db
          .select()
          .from(channelMembers)
          .where(and(eq(channelMembers.channelId, x.id), eq(channelMembers.userId, guest.id)))
      expect(await joined()).toHaveLength(0)
      await json(guest.request(path + '/join-requests', 'POST', {}))
      expect(await joined()).toHaveLength(1)
      await json(owner.request('/servers/' + a.id, 'DELETE'))
      await json(owner.request('/servers/' + b.id, 'DELETE'))
    })
    it('provisions a single personal Space with its owner under simultaneous sign-in', async () => {
      const profile = { id: guest.id, username: 'guest', displayName: 'Owner', avatarUrl: null }
      const results = await Promise.all(
        Array.from({ length: 6 }, () =>
          container.resolve('serverService').ensurePersonalServerForUser(profile),
        ),
      )
      expect(new Set(results.map((s) => s.id)).size).toBe(1)
      const rooms = await json(guest.request('/servers/' + results[0]!.id + '/channels'))
      expect(rooms).toMatchObject([{ name: 'general', isMember: true }])
    })
  },
)
