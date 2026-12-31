import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as schema from '../src/db/schema'
import { businessFixture } from './fixtures/business'
import { projectServicesView } from './fixtures/project-access'

describe.runIf(process.env.DATABASE_URL)(
  'Project invitations across account and creative projections',
  () => {
    const name = 'invites_' + randomUUID().replaceAll('-', '')
    const q = postgres(process.env.DATABASE_URL!, { connection: { search_path: name + ',public' } })
    const { account } = businessFixture(undefined, drizzle(q, { schema }))
    type Actor = Awaited<ReturnType<typeof account>>
    let owner: Actor, guest: Actor, other: Actor
    const project = 'project-' + randomUUID()
    const api = '/project-invitations'
    const room = '/api/v1/project-services/' + project + '/channels'
    const json = async (req: Promise<Response>, code = 200) => {
      const response = await req
      const data = await response.json()
      expect(response.status, JSON.stringify(data).slice(0, 182)).toBe(code)
      return data
    }
    const center = async (person: Actor) =>
      (await json(person.request('/api/v1/notification-center'))).items
    const invite = (clientId = randomUUID(), userId = guest.id, by = owner, projectId = project) =>
      by.request(api, 'POST', { projectId, userId, clientId })
    const decide = (id: string, action = 'accept', by = guest) =>
      by.request(api + '/' + id + '/decision', 'POST', { action })
    beforeAll(async () => {
      await q.unsafe('create schema ' + name)
      const [scope] = await q`select current_schema() as current`
      if (scope?.current !== name) throw Error('Expected isolated contract test schema')
      ;[owner, guest, other] = await Promise.all([account(), account(), account()])
      // Overlay the application-owned projections only. The account service,
      // project channels and notification writes use the real migrated tables.
      for (const relation of [
        'project_channel_reads',
        'project_channel_mutes',
        'project_bookmarks',
        'project_attachment_objects',
        'notification_account_visible_v1',
        'platform_project_guests_v1',
        'project_invitations',
      ])
        await q.unsafe(
          'create view ' + name + '.' + relation + ' as select * from public.' + relation,
        )
      await q.unsafe(`
      create table studio_projects(id text primary key,name text,owner_id text,space_id text,updated_at float,created_at float,status text);
      create table platform_spaces(id text primary key,owner_id text,payload jsonb);
      create table platform_memberships(space_id text,user_id text,role text);
      ${projectServicesView}`)
      await q`insert into studio_projects values(${project},'First project',${owner.id},null,1,1,'active'),
    (${project + '-other'},'Other project',${owner.id},null,1,1,'active')`
    })
    afterAll(async () => {
      try {
        if (owner) {
          await q`delete from channels where project_key=${project}`
          await q`delete from users where id in (${owner.id},${guest.id},${other.id})`
        }
        await q.unsafe('drop schema if exists ' + name + ' cascade')
      } finally {
        await q.end()
      }
    })
    it('requires live friendship and consent, sends precise notifications, and grants only one project', async () => {
      expect(await json(guest.request(api))).toEqual({
        available: false,
        items: [],
        nextOffset: null,
      })
      expect((await invite()).status).toBe(503)
      await q.unsafe(`create view application_project_targets_v1 as
     select id project_key,created_at::text project_generation,space_id,owner_id,name,updated_at from studio_projects where status='active';
     create view studio_project_guest_access_v1 as select i.project_key,i.actor_id,i.invitation_id
     from platform_project_guests_v1 i join application_project_targets_v1 p using(project_key,owner_id,project_generation)
     where p.space_id is not distinct from i.space_id;
     alter view studio_service_access_v1 rename to original_access;
     create view studio_service_access_v1 as select * from original_access union all
       select p.project_key,p.name,p.space_id,g.actor_id,'viewer',p.updated_at from studio_project_guest_access_v1 g
       join application_project_targets_v1 p using(project_key);`)
      expect((await invite()).status).toBe(403)
      const friendship = await json(
        owner.request('/friends/request', 'POST', { userId: guest.id }),
        201,
      )
      expect(await center(guest)).toContainEqual(
        expect.objectContaining({ kind: 'friend.requested' }),
      )
      expect((await invite()).status).toBe(403)
      await json(guest.request('/friends/' + friendship.id + '/accept', 'POST', {}))
      const direct = await json(owner.request('/channels/dm', 'POST', { userId: guest.id }), 201)
      await json(
        owner.request('/channels/' + direct.id + '/messages', 'POST', {
          content: 'Draft',
          clientId: randomUUID(),
        }),
        201,
      )
      expect((await guest.request(room)).status).toBe(404)
      expect((await invite(randomUUID(), owner.id, guest)).status).toBe(403)
      const key = randomUUID()
      const [a, b] = await Promise.all([json(invite(key), 201), json(invite(key), 201)])
      expect(a).toEqual(b)
      expect(a.status).toBe('pending')
      expect((await invite()).status).toBe(409)
      expect((await invite(key, guest.id, owner, project + '-other')).status).toBe(409)
      expect((await guest.request(room)).status).toBe(404)
      expect((await json(guest.request(api))).items).toMatchObject([
        { id: a.id, projectName: 'First project' },
      ])
      expect((await json(other.request(api))).items).toEqual([])
      const entry = {
        kind: 'project.invited',
        target: { type: 'projectInvitation', invitationId: a.id, projectId: project },
      }
      expect(await center(guest)).toContainEqual(expect.objectContaining(entry))
      expect((await decide(a.id, 'accept', owner)).status).toBe(404)
      expect((await decide(a.id, 'revoke', other)).status).toBe(404)
      const responses = await Promise.all([json(decide(a.id)), json(decide(a.id))])
      expect(responses[0]).toEqual(responses[1])
      expect(responses[0].status).toBe('accepted')
      expect(await center(guest)).not.toContainEqual(expect.objectContaining(entry))
      expect(await center(owner)).toContainEqual(
        expect.objectContaining({ ...entry, kind: 'project.accepted' }),
      )
      const channels = await json(guest.request(room))
      expect(channels.canManage).toBe(false)
      expect((await guest.request(room, 'POST', { name: 'New room' })).status).toBe(403)
      const messages = room + '/' + channels.defaultChannelId + '/messages'
      const reply = await json(
        guest.request(messages, 'POST', { clientId: randomUUID(), content: 'Review ready' }),
        200,
      )
      expect((await json(owner.request(messages))).items).toContainEqual(
        expect.objectContaining({ id: reply.id }),
      )
      expect((await guest.request(room.replace(project, project + '-other'))).status).toBe(404)
      expect((await json(decide(a.id, 'revoke', owner))).status).toBe('revoked')
      expect((await guest.request(messages)).status).toBe(404)
      expect(
        (await guest.request(messages, 'POST', { clientId: randomUUID(), content: 'Gone' })).status,
      ).toBe(404)
      expect((await decide(a.id)).status).toBe(409)
      expect((await json(owner.request(api + '?direction=sent'))).items).toEqual([])
      expect(await center(owner)).not.toContainEqual(
        expect.objectContaining({ kind: 'project.accepted' }),
      )
      const declined = await json(invite(), 201)
      expect((await json(decide(declined.id, 'decline'))).status).toBe('declined')
      expect((await decide(declined.id)).status).toBe(409)
      const old = await json(invite(), 201)
      await q`update project_invitations set created_at=now()-interval '10 days',expires_at=now()-interval '1 day' where id=${old.id}`
      expect((await decide(old.id)).status).toBe(409)
      const fresh = await json(invite(), 201)
      await q`update studio_projects set created_at=2 where id=${project}`
      expect((await decide(fresh.id)).status).toBe(404)
      expect((await json(guest.request(api))).items).toEqual([])
      const last = await json(invite(), 201)
      await json(guest.request('/friends/' + friendship.id, 'DELETE'))
      expect((await decide(last.id)).status).toBe(403)
      expect(await center(guest)).not.toContainEqual(
        expect.objectContaining({ kind: 'project.invited' }),
      )
    })
  },
)
