import { randomUUID } from 'node:crypto'
import { eq, inArray } from 'drizzle-orm'
import { expect, it, vi } from 'vitest'
import { createApp } from '../src/bootstrap/application'
import { createAppContainer } from '../src/bootstrap/services'
import { db } from '../src/db'
import { users, agents, rentalContracts } from '../src/db/schema'

it.runIf(process.env.DATABASE_URL)(
  'limits Bot identity and membership payloads and guards rented Bot lifecycle changes',
  async () => {
    const container = createAppContainer(db)
    const app = createApp(container)
    const ids: string[] = []
    const service = container.resolve('botService')
    const rental = container.resolve('rentalService')
    const servers = container.resolve('serverDao')
    const make = async () => {
      const name = 'v' + randomUUID().slice(0, 10)
      const row = await container.resolve('userDao').create({
        username: name,
        email: name + '@example.invalid',
        passwordHash: 'fake-private-hash',
      })
      ids.push(row!.id)
      const token = (await container.resolve('accountCredentials').createSessionTokens(row!))
        .accessToken
      return {
        id: row!.id,
        call: async (path: string, method = 'GET', body?: unknown) => {
          const result = await app.request('/api/bots' + path, {
            method,
            headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
          })
          const value = result.headers.get('content-type')?.includes('application/json')
            ? await result.json()
            : await result.text()
          expect(JSON.stringify(value)).not.toMatch(
            /passwordHash|@example.invalid|fake-private-hash|lastTokenHash|containerId|secret-value|private-config|owner-private-token|@shadowob.bot/,
          )
          return { status: result.status, value }
        },
      }
    }
    let serverId: string | undefined
    try {
      const owner = await make()
      const tenant = await make()
      const hidden = randomUUID()
      const created = await owner.call('', 'POST', {
        username: 'bt' + randomUUID().slice(0, 12),
        name: 'Shareable Agent',
        botMode: 'shareable',
        description: 'Test description',
        allowedServerIds: [hidden],
        config: {
          custom: 'private-config',
          botTag: 'test',
          lastToken: 'owner-private-token',
          providerKey: 'secret-value',
        },
      })
      expect(created.status).toBe(201)
      expect(
        (await owner.call('', 'POST', { username: 'ignored', name: 'One', displayName: 'Two' }))
          .status,
      ).toBe(400)
      const { id, userId } = created.value
      ids.push(userId)
      const path = '/' + id
      for (const patch of [
        {},
        { name: '  ' },
        { displayName: 'Other' },
        { username: 'other' },
        { kernelType: 'fake' },
        { config: {} },
        { enabled: false, typo: 1 },
      ]) {
        expect((await owner.call(path, 'PATCH', patch)).status).toBe(400)
      }
      expect(created.value.config).toEqual({
        botTag: 'test',
        description: 'Test description',
        botMode: 'shareable',
        allowedServerIds: [hidden],
      })
      expect((await container.resolve('agentDao').findById(id))?.config).not.toHaveProperty(
        'lastToken',
      )
      await service.generateToken(id, owner.id)
      await db.update(agents).set({ containerId: 'private-config' }).where(eq(agents.id, id))
      expect((await tenant.call(path, 'PATCH', { enabled: false })).status).toBe(403)
      expect((await owner.call(path, 'PATCH', { enabled: false })).value).toMatchObject({
        enabled: false,
        status: 'stopped',
        lastHeartbeat: null,
      })
      await expect(service.heartbeat(id, userId)).rejects.toMatchObject({ status: 409 })
      for (const old of ['/start', '/stop'])
        expect((await owner.call(path + old, 'POST')).status).toBe(404)
      expect((await owner.call(path, 'PATCH', { enabled: true })).value).toMatchObject({
        enabled: true,
        status: 'stopped',
      })
      await service.heartbeat(id, userId)
      expect((await owner.call(path)).value.status).toBe('running')
      const listing = await rental.createListing(owner.id, {
        botId: id,
        title: 'Test Bot',
        baseDailyRate: 0,
        messageFee: 0,
        listingStatus: 'active',
      })
      const contract = await rental.signContract(tenant.id, {
        listingId: listing.id,
        quoteId: (await rental.quote(tenant.id, listing.id, 1)).quoteId,
        idempotencyKey: randomUUID(),
        durationHours: 1,
        agreedToTerms: true,
      })
      const dashboard = await tenant.call(path + '/dashboard')
      expect(dashboard.status).toBe(200)
      expect(dashboard.value.recentEvents).toEqual([])
      expect(dashboard.value).not.toHaveProperty('rentalStats')
      const server = await servers.create({ ownerId: owner.id, name: 'Directory' })
      serverId = server!.id
      await servers.addMember(serverId, owner.id, 'owner')
      await servers.addMember(serverId, tenant.id)
      // The expiry worker has not updated the status yet.
      await db
        .update(rentalContracts)
        .set({
          startsAt: new Date(Date.now() - 7200000),
          expiresAt: new Date(Date.now() - 3600000),
        })
        .where(eq(rentalContracts.id, contract.id))
      expect((await tenant.call(path + '/dashboard')).status).toBe(403)
      expect((await servers.installBots(serverId, tenant.id, [id])).failed).toEqual([
        { botId: id, error: 'Not the Bot owner or active tenant' },
      ])
      expect(await servers.getMember(serverId, userId)).toBeNull()
      await db
        .update(rentalContracts)
        .set({ startsAt: contract.startsAt, expiresAt: contract.expiresAt })
        .where(eq(rentalContracts.id, contract.id))
      for (const visitor of [owner, tenant])
        expect(
          (await visitor.call(path + '/dashboard/events', 'POST', { eventType: 'invalid' })).status,
        ).toBe(404)
      const byId = vi.spyOn(service, 'getById')
      const profiles = vi.spyOn(container.resolve('userDao'), 'contactProfiles')
      const leased = await tenant.call('?includeRentals=true')
      expect(leased.status).toBe(200)
      expect(byId).not.toHaveBeenCalled()
      expect(profiles).toHaveBeenCalledOnce()
      expect((await owner.call(path)).status).toBe(200)
      expect(byId).toHaveBeenCalledTimes(1)
      byId.mockRestore()
      profiles.mockRestore()
      expect(leased.value).toMatchObject([
        {
          id,
          accessRole: 'tenant',
          activeContractId: contract.id,
          owner: { id: owner.id },
          botUser: { id: userId },
          config: { botTag: 'test' },
        },
      ])
      expect(JSON.stringify(leased.value)).not.toContain(hidden)
      expect(leased.value[0].owner).not.toHaveProperty('economyStatus')
      expect(leased.value[0].owner).not.toHaveProperty('isAdmin')
      expect((await tenant.call(path)).status).toBe(403)
      expect((await owner.call(path)).status).toBe(200)
      expect((await owner.call('')).status).toBe(200)
      expect(
        (await owner.call(path, 'PATCH', { botMode: 'private', name: 'Uncommitted' })).status,
      ).toBe(409)
      expect((await owner.call(path, 'DELETE')).status).toBe(409)
      const current = await service.getById(id)
      expect(current?.botUser?.displayName).toBe('Shareable Agent')
      expect(current?.config.botMode).toBe('shareable')
      expect(JSON.stringify([current?.owner, current?.botUser])).not.toMatch(/email|passwordHash/)
      expect((await servers.installBots(serverId, tenant.id, [id, id])).added).toMatchObject([
        { botId: id, userId },
      ])
      const channel = await container.resolve('channelDao').create({ name: 'Test', serverId })
      await container.resolve('channelMemberDao').add(channel!.id, userId)
      const access = container.resolve('channelMemberDao')
      const viewer = await make()
      for (const actor of [tenant, owner, viewer]) {
        if (actor !== owner) await servers.addMember(serverId, actor.id)
        await access.add(channel!.id, actor.id)
      }
      const policies = path + '/policies'
      const target = { serverId, channelId: channel!.id }
      const write = (actor: typeof owner, fields: object) =>
        actor.call(policies, 'PATCH', { policies: [{ ...target, ...fields }] })
      const read = (actor: typeof owner) => actor.call(policies + '/effective/' + channel!.id)
      expect((await write(viewer, { reply: false })).status).toBe(403)
      expect((await write(tenant, { voice: { listen: false } })).status).toBe(403)
      expect((await write(tenant, { config: { ownerId: tenant.id } })).status).toBe(400)
      expect(
        (await tenant.call(policies, 'PATCH', { policies: [{ serverId, reply: false }] })).status,
      ).toBe(403)
      const [text, voice] = await Promise.all([
        write(tenant, { reply: false, config: { keywords: ['ping'], replyToBots: true } }),
        write(owner, { voice: { listen: false, consumeAudio: false } }),
      ])
      expect([text.status, voice.status]).toEqual([200, 200])
      expect(text.value[0].id).toEqual(voice.value[0].id)
      expect((await read(tenant)).value).toMatchObject({
        reply: false,
        mentionOnly: true,
        config: { keywords: ['ping'], replyToBots: true },
        voice: { listen: false, consumeAudio: false },
      })
      expect((await read(viewer)).value).not.toHaveProperty('config')
      expect((await tenant.call(policies)).status).toBe(403)
      const directories = [
        await servers.getMembers(serverId),
        await container.resolve('channelMemberDao').getMembersWithUsers(channel!.id),
      ]
      for (const rows of directories) {
        expect(rows.find((row) => row.userId === userId)?.bot?.config).toEqual({
          botTag: 'test',
          description: 'Test description',
          botMode: 'shareable',
        })
        expect(JSON.stringify(rows)).not.toMatch(
          /passwordHash|lastToken|containerId|providerKey|allowedServerIds/,
        )
      }
      await rental.terminateContract(contract.id, tenant.id)
      expect((await write(tenant, { reply: true })).status).toBe(403)
      expect((await read(tenant)).value).not.toHaveProperty('config')
      expect((await tenant.call(path + '/dashboard')).status).toBe(403)
      expect((await tenant.call('?includeRentals=true')).value).toEqual([])
      expect((await owner.call(path, 'PATCH', { botMode: 'private' })).status).toBe(200)
      expect((await owner.call(path, 'DELETE')).status).toBe(200)
      expect(await service.getById(id)).toBeNull()
      expect(await container.resolve('userDao').findById(userId)).toBeNull()
    } finally {
      if (serverId) await servers.delete(serverId)
      if (ids.length) await db.delete(users).where(inArray(users.id, ids))
    }
  },
)
