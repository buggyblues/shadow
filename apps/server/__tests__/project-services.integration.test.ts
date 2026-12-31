import { businessFixture } from './fixtures/business'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { accountContract } from '../../../packages/sdk/src/account-contract'
import { projectServicesView } from './fixtures/project-access'
import { createProjectServicesHandler } from '../src/modules/projects/routes/project-services.handler'
import { accountFixture } from './fixtures/account-site'
import {
  installProjectMessageFeatures,
  observeProjectHints,
  projectHint,
  projectStorageTables,
} from './fixtures/project-channels'

const origin = 'https://studio.localhost',
  base = '/api/v1/project-services'
let site: Awaited<ReturnType<typeof accountFixture>>
const request = (path: string, cookie: string, body?: object, method = body ? 'POST' : 'GET') =>
  site.app.request(origin + path, {
    method,
    headers: { origin, cookie, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
async function user(name: string) {
  const r = await request('/api/auth/sign-up/email', '', {
    name,
    password: randomUUID(),
    email: randomUUID() + '@example.test',
  })
  expect(r.status).toBe(200)
  return {
    id: ((await r.json()) as { user: { id: string } }).user.id,
    cookie: r.headers.get('set-cookie')!.split(';')[0]!,
  }
}
type Member = Awaited<ReturnType<typeof user>>
let alice: Member, bob: Member, guest: Member
beforeAll(async () => {
  site = await accountFixture(origin, [
    'channels',
    'messages',
    'reactions',
    ...projectStorageTables,
    'project_computers',
    'cloud_computers',
  ])
  await installProjectMessageFeatures(site.client)
  site.app.route(base, createProjectServicesHandler(site.db))
  expect((await request(base, '')).status).toBe(401)
  ;[alice, bob, guest] = (await Promise.all(['Alice', 'Bob', 'Eve'].map(user))) as [
    Member,
    Member,
    Member,
  ]
  expect((await request(base, alice.cookie)).status).toBe(503)
  await site.client.unsafe(`
   create table platform_spaces(id text primary key,owner_id text,payload jsonb);
   create table platform_memberships(space_id text,user_id text,role text);
   create table studio_projects(id text primary key,name text,owner_id text,space_id text,status text,updated_at bigint);
 `)
  await site.client.unsafe(projectServicesView)
  await site.client`insert into platform_spaces values('one',${alice.id},'{}')`
  await site.client`insert into platform_memberships values('one',${bob.id},'viewer')`
  await site.client`insert into studio_projects values
  ('p','Team',${alice.id},'one','active',1),('q','Private',${alice.id},null,'active',1),('s','Archived',${alice.id},null,'archived',1)`
}, 20000)
afterAll(() => site?.close())

it('keeps the HTTP account and project registrations aligned with the public contract', () => {
  const contracts = accountContract(site.site.name).paths
  const mounted = new Set(
    businessFixture().app.routes.map((r) => r.method + ' ' + r.path.replace(/:[^/]+/g, '{}')),
  )
  for (const [path, ops] of Object.entries(contracts))
    for (const key of Object.keys(ops))
      expect(mounted.has(key.toUpperCase() + ' ' + path.replace(/\{\w+\}/g, '{}')), path).toBe(true)
})
it('resolves a deep link independently of literal search and the page cursor, with live ACLs', async () => {
  const list = async (query: string, member = alice) => {
    const response = await request(base + '?' + query, member.cookie)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toContain('no-store')
    return response.json() as Promise<{
      items: { projectId: string; name: string }[]
      selected?: { projectId: string; role: string } | null
      nextCursor: string | null
    }>
  }
  const page = await list('limit=1&selected=q')
  expect(page).toMatchObject({
    items: [{ projectId: 'p' }],
    nextCursor: 'p',
    selected: { projectId: 'q', role: 'owner' },
  })
  expect(page.selected).not.toHaveProperty('extra')
  expect(page.items[0]).not.toHaveProperty('extra')
  expect(await list('limit=1&selected=p&after=p')).toMatchObject({
    items: [{ projectId: 'q' }],
    nextCursor: null,
    selected: { projectId: 'p' },
  })
  expect(await list('q=tEa&selected=q', bob)).toMatchObject({
    items: [{ projectId: 'p' }],
    selected: null,
  })
  expect(await list('q=tEa&selected=q')).toMatchObject({
    items: [{ projectId: 'p' }],
    selected: { projectId: 'q' },
  })
  expect(await list('q=p&selected=p', guest)).toEqual({
    items: [],
    nextCursor: null,
    selected: null,
  })
  for (const id of ['s', 'unknown', 'q']) {
    expect(await list('q=%25&selected=' + id, bob)).toEqual({
      items: [],
      nextCursor: null,
      selected: null,
    })
  }
  await site.client`insert into studio_projects
    select 'z' || lpad(n::text, 3, '0'), 'Demo 书_100% ' || n, ${alice.id}, null,'active',1 from generate_series(1,105) n`
  try {
    const full = await list('q=' + encodeURIComponent('书_100%') + '&selected=z105')
    expect(full.items).toHaveLength(100)
    expect(full.selected?.projectId).toBe('z105')
    expect(full.nextCursor).toBe('z100')
    const next = await list('after=' + full.nextCursor + '&q=' + encodeURIComponent('书_100%'))
    expect(next.items.map((item) => item.projectId)).toEqual([
      'z101',
      'z102',
      'z103',
      'z104',
      'z105',
    ])
    expect(next.nextCursor).toBeNull()
    expect(next).not.toHaveProperty('selected')
    expect((await list('q=' + encodeURIComponent('书%100'))).items).toEqual([])
    expect((await list('q=demo', bob)).items).toEqual([])
  } finally {
    await site.client`delete from studio_projects where id like 'z%'`
  }
  for (const query of [
    'limit=0',
    'limit=101',
    'selected=../p',
    'after=bad%2F',
    'q=%00',
    'q=' + 'x'.repeat(129),
  ])
    expect((await request(base + '?' + query, alice.cookie)).status).toBe(400)
})
it('deduplicates concurrent sends and invalidations, isolates cursors and keeps new messages unread', async ({
  onTestFinished,
}) => {
  const { signals, stop } = await observeProjectHints(site.client)
  onTestFinished(stop)
  const room = base + '/p/channels/general/messages'
  const clientId = randomUUID(),
    input = { clientId, content: 'Private draft' }
  const replies = await Promise.all(
    Array.from({ length: 6 }, () => request(room, bob.cookie, input)),
  )
  const messages = await Promise.all(replies.map((r) => r.json() as Promise<{ id: string }>))
  expect(replies.every((r) => r.status === 200)).toBe(true)
  expect(new Set(messages.map((r) => r.id)).size).toBe(1)
  await expect.poll(() => [...signals].sort()).toEqual([alice.id, bob.id].map(projectHint).sort())
  expect((await request(room, bob.cookie, { ...input, content: 'Unrelated' })).status).toBe(409)
  expect(await (await request(base, guest.cookie)).json()).toEqual({ items: [], nextCursor: null })
  for (const path of ['/s/channels/general/messages', '/q/channels/general/messages'])
    expect((await request(base + path, bob.cookie)).status).toBe(404)
  expect((await request(room, guest.cookie, input)).status).toBe(404)
  const more = (await (
    await request(room, bob.cookie, { ...input, clientId: randomUUID() })
  ).json()) as { id: string }
  const privateMessage = (await (
    await request(base + '/q/channels/general/messages', alice.cookie, input)
  ).json()) as { id: string }
  expect(
    await (await request(room + '?before=' + privateMessage.id, alice.cookie)).json(),
  ).toMatchObject({ items: [] })
  const read = (through: string) =>
    request(base + '/p/channels/general/read', alice.cookie, { through }, 'PUT').then((r) =>
      r.json(),
    )
  expect(await read(privateMessage.id)).toEqual({ changed: 0 })
  expect(await read(messages[0]!.id)).toEqual({ changed: 1 })
  expect(await read(messages[0]!.id)).toEqual({ changed: 0 })
  expect(await (await request(base, alice.cookie)).json()).toMatchObject({
    items: [{ role: 'owner', unread: 1 }, { unread: 0 }],
  })
  expect(await read(more.id)).toEqual({ changed: 1 })
  expect(await (await request(room + '?before=' + more.id, alice.cookie)).json()).toMatchObject({
    items: [messages[0]],
  })
  expect(JSON.stringify(await site.client`select * from project_channel_reads`)).not.toContain(
    input.content,
  )
})
it('rechecks live membership and machine ownership for every read, association and send', async () => {
  const computerId = randomUUID(),
    workspaceId = randomUUID()
  await site.client`insert into cloud_computers(id,user_id,public_id,workspace_id,request_key,request_digest) values(${computerId},${bob.id},'co-owned',${workspaceId},${randomUUID()},${'e'.repeat(64)})`
  const link = (owner: Member) => request(base + '/p/computer', owner.cookie, { computerId }, 'PUT')
  expect((await link(alice)).status).toBe(404)
  expect((await link(bob)).status).toBe(200)
  expect(await (await request(base, alice.cookie)).json()).toMatchObject({
    items: [{ computerId: null, workspaceId: null }, {}],
  })
  expect(await (await request(base, bob.cookie)).json()).toMatchObject({
    items: [{ role: 'viewer', computerId, workspaceId }],
  })
  await site.client`update cloud_computers set destroyed_at=now() where id=${computerId}`
  expect((await link(bob)).status).toBe(404)
  expect(await (await request(base, bob.cookie)).json()).toMatchObject({
    items: [{ computerId: null, workspaceId: null }],
  })
  await site.client`delete from platform_memberships where user_id=${bob.id}`
  expect(await (await request(base + '?selected=p', bob.cookie)).json()).toEqual({
    items: [],
    nextCursor: null,
    selected: null,
  })
  expect((await request(base + '/p/channels/general/messages', bob.cookie)).status).toBe(404)
  expect(
    (
      await request(base + '/p/channels/general/messages', bob.cookie, {
        clientId: randomUUID(),
        content: 'closed',
      })
    ).status,
  ).toBe(404)
  expect(await (await request(base, bob.cookie)).json()).toMatchObject({ items: [] })
  await site.client`update platform_spaces set payload='{"status":"archived"}'`
  expect((await request(base + '/p/channels/general/messages', alice.cookie)).status).toBe(404)
})
