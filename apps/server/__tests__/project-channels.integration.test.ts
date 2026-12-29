import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { projectServicesView, referenceViews } from './fixtures/project-access'
import { createProjectServicesHandler } from '../src/modules/projects/routes/project-services.handler'
import { workspaceClient } from '../src/lib/workspace-objects'
import { collectWorkspaceStorage } from '../src/modules/storage/services/workspace-gc.service'
import { usage } from '../src/modules/storage/services/workspace-quota.service'
import { accountFixture } from './fixtures/account-site'
import {
  installProjectMessageFeatures,
  observeProjectHints,
  projectHint,
  projectStorageTables,
} from './fixtures/project-channels'

const origin = 'https://hub.localhost',
  base = '/api/v1/project-services'
type Person = { cookie: string; id: string }
let site: Awaited<ReturnType<typeof accountFixture>>
let owner: Person, editor: Person, viewer: Person, outsider: Person
async function signUp(name: string) {
  const response = await site.app.request(origin + '/api/auth/sign-up/email', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ email: randomUUID() + '@test.example', name, password: randomUUID() }),
  })
  expect(response.status).toBe(200)
  return {
    id: ((await response.json()) as { user: { id: string } }).user.id,
    cookie: response.headers.get('set-cookie')!.split(';')[0]!,
  }
}
async function call(
  person: Person,
  path: string,
  body?: object,
  method = body ? 'POST' : 'GET',
  status = 200,
) {
  const response = await site.app.request(origin + base + path, {
    method,
    headers: {
      origin,
      cookie: person.cookie,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await response.json()
  expect(response.status, method + ' ' + path + ' ' + JSON.stringify(data)).toBe(status)
  expect(response.headers.get('cache-control')).toContain('no-store')
  return data as {
    id: string
    items: { id: string; userId: string; unread: number; content: string }[]
    nextCursor: string | null
    nextAfter: string | null
    changed: number
  }
}
const send = (content: string) => ({ clientId: randomUUID(), content })
const channel = (key: string, id = 'general') => '/' + key + '/channels/' + id
const history = (key: string, id = 'general') => channel(key, id) + '/messages'

const storage = process.env.SHADOW_TEST_RUSTFS === '1' ? workspaceClient() : null
const multipart = (
  input: object,
  bytes = new Uint8Array([1, 2, 3, 4]),
  name = 'Shot 100%_1.bin',
) => {
  const form = new FormData()
  form.set('message', JSON.stringify(input))
  form.set('file', new File([bytes], name, { type: 'application/octet-stream' }))
  return form
}
function upload(person: Person, room: string, form: FormData) {
  return site.app.request(origin + base + room + '/attachments', {
    method: 'POST',
    body: form,
    headers: { origin, cookie: person.cookie },
  })
}

it('rejects unauthorized and forged attachments before object I/O', async () => {
  const path = history('j'),
    msg = { clientId: randomUUID() }
  expect((await upload(outsider, path, multipart(msg))).status).toBe(404)
  expect((await upload(owner, path, multipart({ ...msg, sha256: 'a'.repeat(64) }))).status).toBe(
    400,
  )
  expect((await upload(owner, path, multipart(msg, new Uint8Array()))).status).toBe(400)
  const repeated = multipart(msg)
  repeated.append('file', new File(['x'], 'other.bin'))
  expect((await upload(owner, path, repeated)).status).toBe(400)
  const tooLarge = await upload(owner, path, multipart(msg, new Uint8Array(16 * 1024 * 1024 + 1)))
  expect(tooLarge.status).toBe(413)
  expect(await tooLarge.json()).toEqual({ code: 'ATTACHMENT_TOO_LARGE' })
  expect((await call(owner, path)).items).toEqual([])
})

it.skipIf(!storage)(
  'streams private files, enforces shared deduplicated quota and collects withdrawn bytes',
  async () => {
    const bucket = 'shadow-project-im-' + randomUUID()
    await storage!.makeBucket(bucket)
    try {
      vi.stubEnv('SHADOW_WORKSPACE_BUCKET', bucket)
      vi.stubEnv('SHADOW_WORKSPACE_QUOTA_BYTES', '4')
      vi.stubEnv('SHADOW_WORKSPACE_RETENTION_DAYS', '30')
      const path = history('j'),
        input = { clientId: randomUUID() }
      const owned = await call(editor, '/j/channels', { name: 'Private files' })
      const other = history('j', owned.id)
      const added = await upload(viewer, path, multipart(input))
      expect(added.status).toBe(200)
      const message = (await added.json()) as { id: string; attachments: { id: string }[] }
      expect(message).toMatchObject({
        content: '',
        attachments: [
          {
            id: expect.any(String),
            filename: 'Shot 100%_1.bin',
            size: 4,
            contentType: 'application/octet-stream',
          },
        ],
      })
      expect(JSON.stringify(message)).not.toContain(bucket)
      expect(JSON.stringify(message)).not.toContain('sha256')
      expect(await (await upload(viewer, path, multipart(input))).json()).toEqual(message)
      expect(
        (await upload(viewer, path, multipart(input, new Uint8Array([1, 2, 3, 5])))).status,
      ).toBe(409)
      expect((await call(owner, path + '?q=%25_1.BIN')).items).toMatchObject([{ id: message.id }])
      const suffix = '/' + message.id + '/attachments/' + message.attachments[0]!.id
      const download = (actor: Person, route = path) =>
        site.app.request(origin + base + route + suffix, {
          headers: { origin, cookie: actor.cookie },
        })
      expect((await download(outsider)).status).toBe(404)
      await site.client`INSERT INTO platform_memberships VALUES ('team',${outsider.id},'viewer')`
      expect([...new Uint8Array(await (await download(outsider)).arrayBuffer())]).toEqual([
        1, 2, 3, 4,
      ])
      await site.client`DELETE FROM platform_memberships WHERE user_id=${outsider.id}`
      expect((await download(outsider)).status).toBe(404)
      expect((await download(owner, other)).status).toBe(404)
      expect((await download(owner, history('k'))).status).toBe(404)
      const response = await download(owner)
      expect(response.status).toBe(200)
      expect(response.headers.get('Content-Disposition')).toMatch(
        /^attachment; filename\*=UTF-8''Shot%20100%25_1\.bin$/,
      )
      expect(response.headers.get('Content-Length')).toBe('4')
      expect(response.headers.get('Content-Type')).toBe('application/octet-stream')
      expect(response.headers.get('Cache-Control')).toContain('no-store')
      expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff')
      expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([1, 2, 3, 4])
      const quota = await upload(viewer, path, multipart(send('rejected'), new Uint8Array([0])))
      expect(quota.status).toBe(413)
      expect(await quota.json()).toEqual({ code: 'STORAGE_QUOTA_EXCEEDED' })
      expect((await call(owner, path)).items).toHaveLength(1)
      expect((await upload(viewer, other, multipart(send('same bytes')))).status).toBe(200)
      const workspaceId = randomUUID()
      await site.client`INSERT INTO sandbox_snapshots(user_id,workspace_id,revision,name,manifest)
      SELECT user_id,${workspaceId},1,'same digest',manifest FROM project_attachment_objects WHERE attachment_id=${message.attachments[0]!.id}`
      expect(await usage(site.db, viewer.id)).toMatchObject({ bytes: 4, objects: 1, versions: 3 })
      const future = Date.now() + 2 * 86400000
      await site.client.unsafe(
        'ALTER TABLE project_attachment_objects DISABLE TRIGGER project_attachment_accounting',
      )
      try {
        await expect(collectWorkspaceStorage(site.db, future)).rejects.toThrow(
          'accounting mismatch',
        )
      } finally {
        await site.client.unsafe(
          'ALTER TABLE project_attachment_objects ENABLE TRIGGER project_attachment_accounting',
        )
      }
      expect(await collectWorkspaceStorage(site.db, future)).toMatchObject({ objects: 0 })
      await call(owner, path + '/' + message.id, undefined, 'DELETE')
      expect((await download(owner)).status).toBe(404)
      expect((await call(owner, path + '?q=Shot')).items).toHaveLength(0)
      expect(await usage(site.db, viewer.id)).toMatchObject({ bytes: 4, versions: 2 })
      await call(owner, channel('j', owned.id), undefined, 'DELETE')
      expect(await usage(site.db, viewer.id)).toMatchObject({ bytes: 4, versions: 1 })
      expect(await collectWorkspaceStorage(site.db, future)).toMatchObject({ objects: 0 })
      await site.client`DELETE FROM sandbox_snapshots WHERE workspace_id=${workspaceId}`
      expect(await usage(site.db, viewer.id)).toMatchObject({ bytes: 0, objects: 0, versions: 0 })
      expect(await collectWorkspaceStorage(site.db)).toMatchObject({ objects: 0 })
      expect(await collectWorkspaceStorage(site.db, future)).toMatchObject({ objects: 1 })
      // Two simultaneous storage writers, distinct channel locks, one owner.
      // Only one may commit. A preflight orphan is collected after the grace.
      const extra = await call(editor, '/k/channels', { name: 'Parallel' })
      const rooms = [history('k'), history('k', extra.id)]
      const races = await Promise.all(
        rooms.map((target, i) =>
          upload(viewer, target, multipart(send('race'), new Uint8Array([0, 0, 0, i]))),
        ),
      )
      expect(races.map((r) => r.status).sort()).toEqual([200, 413])
      const win = races.findIndex((r) => r.status === 200)
      const success = (await races[win]!.json()) as { id: string }
      expect((await call(owner, rooms[1 - win]!)).items).toHaveLength(0)
      expect(await usage(site.db, viewer.id)).toMatchObject({ bytes: 4, objects: 1, versions: 1 })
      await call(owner, rooms[win] + '/' + success.id, undefined, 'DELETE')
      expect(await usage(site.db, viewer.id)).toMatchObject({ bytes: 0 })
      expect((await collectWorkspaceStorage(site.db, future)).objects).toBeGreaterThanOrEqual(1)
      const remaining = []
      for await (const item of storage!.listObjectsV2(bucket, '', true)) remaining.push(item.name)
      expect(remaining).toEqual([])
    } finally {
      vi.unstubAllEnvs()
      for await (const item of storage!.listObjectsV2(bucket, '', true))
        if (item.name) await storage!.removeObject(bucket, item.name)
      await storage!.removeBucket(bucket)
    }
  },
  30000,
)

it('limits literal search, pinned messages and a nested thread to the current project channel', async () => {
  const room = await call(editor, '/i/channels', { name: 'Replies' })
  const path = history('i', room.id)
  const root = await call(viewer, path, send('100%_Shot'))
  const child = await call(owner, path, { ...send('reply'), replyToId: root.id })
  const grandchild = await call(editor, path, { ...send('child'), replyToId: child.id })
  const separate = await call(owner, path, send('100 extra shot'))
  const unrelated = await call(viewer, history('i'), send('100%_Shot'))
  expect(root).toMatchObject({
    isPinned: false,
    threadRootId: root.id,
    replyCount: 0,
    attachments: [],
  })
  expect(grandchild).toMatchObject({ threadRootId: root.id, replyCount: 2 })
  expect((await call(viewer, path + '?q=%25_shOT')).items.map((x) => x.id)).toEqual([root.id])
  await call(viewer, path + '?q=a&q=b', undefined, 'GET', 400)
  await call(viewer, path + '?pinned=true&q=x', undefined, 'GET', 400)
  await call(viewer, path + '?thread=' + root.id + '&around=' + root.id, undefined, 'GET', 400)
  await call(viewer, path + '?thread=' + unrelated.id, undefined, 'GET', 404)
  await call(viewer, path + '/' + root.id + '/pin', undefined, 'PUT', 403)
  await call(editor, path + '/' + unrelated.id + '/pin', undefined, 'PUT', 404)
  for (const actor of [owner, editor])
    expect(await call(actor, path + '/' + root.id + '/pin', undefined, 'PUT')).toMatchObject({
      isPinned: true,
      revision: 1,
    })
  expect((await call(viewer, path + '?pinned=true')).items.map((x) => x.id)).toEqual([root.id])
  await call(owner, path + '/' + root.id + '/pin', undefined, 'DELETE')
  expect((await call(viewer, path + '?pinned=true')).items).toEqual([])
  for (const anchor of [root, child, grandchild]) {
    const entries = await call(viewer, path + '?thread=' + anchor.id)
    expect(entries.items.map((x) => x.id)).toEqual([root.id, child.id, grandchild.id])
    expect(entries.items[0]).toMatchObject({ replyCount: 2 })
    expect(entries.items.some((x) => x.id === separate.id)).toBe(false)
  }
  await call(editor, path + '/' + child.id + '/pin', undefined, 'PUT')
  await call(owner, path + '/' + child.id, undefined, 'DELETE')
  expect((await call(viewer, path + '?pinned=true')).items).toEqual([])
  expect((await call(viewer, path + '?q=reply')).items).toEqual([])
  expect(
    (await call(viewer, path + '?thread=' + grandchild.id + '&after=' + child.id)).items,
  ).toMatchObject([{ id: grandchild.id, replyCount: 1 }])
  await call(editor, path + '/' + child.id + '/pin', undefined, 'PUT', 404)
})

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
  ;[owner, editor, viewer, outsider] = await Promise.all([
    signUp('Owner'),
    signUp('Editor'),
    signUp('Viewer'),
    signUp('Visitor'),
  ])
  await site.client.unsafe(`
    CREATE TABLE platform_spaces(id text PRIMARY KEY,owner_id text,payload jsonb);
    CREATE TABLE platform_memberships(space_id text,user_id text,role text);
    CREATE TABLE studio_projects(id text PRIMARY KEY,name text,owner_id text,space_id text,status text,updated_at bigint);
    CREATE TABLE studio_canvas_pages(project_id text,id text,PRIMARY KEY(project_id,id));
    CREATE TABLE studio_reference_placements(project_id text,page_id text,id text,PRIMARY KEY(project_id,page_id,id));
    CREATE TABLE studio_canvas_members(project_id text,user_id text);
  `)
  await site.client.unsafe(projectServicesView + referenceViews)
  await site.client`INSERT INTO platform_spaces VALUES ('team',${owner.id},'{}')`
  await site.client`INSERT INTO platform_memberships VALUES ('team',${editor.id},'editor'),('team',${viewer.id},'viewer')`
  await site.client`INSERT INTO studio_projects
    SELECT id,id,${owner.id},'team','active',1 FROM unnest(ARRAY['a','b','c','d','e','f','g','h','i','j','k']) id`
  await site.client`INSERT INTO studio_projects VALUES ('personal','personal',${editor.id},null,'active',1)`
  await site.client`INSERT INTO studio_canvas_members VALUES ('a',${outsider.id})`
  await site.client`INSERT INTO studio_canvas_pages VALUES ('c','page'),('b','page'),('b','other')`
  await site.client`INSERT INTO studio_reference_placements VALUES ('c','page','node'),('b','page','private')`
}, 30000)
afterAll(() => site?.close())

it('projects the live roster, never a team ID, page-only guest, or stand-alone channel membership', async () => {
  const directory = await call(viewer, '/a/channels')
  expect(directory).toEqual({
    items: [
      {
        id: 'general',
        name: 'general',
        topic: null,
        position: 0,
        isDefault: true,
        unread: 0,
        lastMessageAt: null,
      },
    ],
    defaultChannelId: 'general',
    canManage: false,
  })
  expect(await site.client`SELECT id FROM channels WHERE project_key='a'`).toHaveLength(0)
  const first = await call(viewer, '/a/members?limit=2')
  const last = await call(viewer, '/a/members?after=' + first.nextCursor)
  const roster = [...first.items, ...last.items]
  expect(roster.map((m) => m.userId)).toEqual([owner.id, editor.id, viewer.id].sort())
  expect(roster).toContainEqual({ userId: owner.id, name: 'Owner', role: 'owner', avatarUrl: null })
  expect(last.nextCursor).toBeNull()
  for (const path of ['/a/channels', '/a/members', history('a'), '/team/channels']) {
    await call(outsider, path, undefined, 'GET', 404)
  }
  await call(owner, '/personal/members', undefined, 'GET', 404)
  expect((await call(editor, '/personal/members')).items).toHaveLength(1)
  await call(viewer, '/a/channels', { name: 'blocked' }, 'POST', 403)
  await call(owner, channel('a'), undefined, 'DELETE', 409)
  await call(owner, channel('a'), { name: 'new' }, 'PATCH', 409)
  await call(owner, '/a/channels', { name: 'private', members: [viewer.id] }, 'POST', 400)
  const room = await call(editor, '/a/channels', { name: '  Story  ', topic: ' Read ' })
  expect(room).toMatchObject({ name: 'Story', position: 1, isDefault: false, topic: 'Read' })
  await call(editor, '/a/channels', { name: 'sTORy' }, 'POST', 409)
  await call(owner, '/a/channels', { name: 'GENERAL' }, 'POST', 409)
  const path = channel('a', room.id)
  expect(await call(owner, path, { name: 'Art', topic: null }, 'PATCH')).toMatchObject({
    id: room.id,
    name: 'Art',
    topic: null,
  })
  await call(viewer, path, undefined, 'DELETE', 403)
  await call(owner, channel('b', room.id), { name: 'Other' }, 'PATCH', 404)
  await call(viewer, history('b', room.id), undefined, 'GET', 404)
  await call(viewer, history('b', room.id), send('invalid'), 'POST', 404)
  const item = await call(viewer, path + '/messages', send('hello'))
  expect((await call(owner, history('a'))).items).toEqual([])
  expect((await call(owner, '/a/channels')).items[1]?.unread).toBe(1)
  expect(await call(editor, path, undefined, 'DELETE')).toEqual({ archived: true })
  await call(viewer, path + '/messages', undefined, 'GET', 404)
  await call(viewer, path + '/messages/' + item.id, { content: 'edit', revision: 1 }, 'PATCH', 404)
  expect((await call(owner, '/a/channels')).items).toHaveLength(1)
  expect(await call(owner, '?q=a&selected=a')).toMatchObject({
    selected: { projectId: 'a', unread: 0 },
  })
  expect((await call(editor, '/a/channels', { name: 'Art' })).id).not.toBe(room.id)
})

it('keeps legacy clients in general and advances independent monotonic channel cursors', async ({
  onTestFinished,
}) => {
  const room = await call(owner, '/b/channels', { name: 'Layout' })
  const other = history('b', room.id)
  const general = history('b')
  const { signals, stop } = await observeProjectHints(site.client)
  onTestFinished(stop)
  const input = send('first')
  const receipts = await Promise.all(Array.from({ length: 5 }, () => call(viewer, other, input)))
  expect(new Set(receipts.map((m) => m.id)).size).toBe(1)
  await expect
    .poll(() => [...signals].sort())
    .toEqual([viewer.id, editor.id, owner.id].map(projectHint).sort())
  const first = receipts[0]!
  const inDefault = await call(viewer, general, input)
  expect(inDefault.id).not.toBe(first.id)
  expect(inDefault.channelId).toBe('general')
  expect((await call(viewer, general, input)).id).toBe(inDefault.id)
  const second = await call(editor, other, send('second'))
  const third = await call(viewer, other, send('third'))
  expect((await call(owner, general)).items).toEqual([inDefault])
  expect((await call(owner, other + '?before=' + inDefault.id)).items).toEqual([])
  await call(owner, other + '?around=' + inDefault.id, undefined, 'GET', 404)
  await call(owner, other, { ...send('invalid'), replyToId: inDefault.id }, 'POST', 404)
  const read = (id: string) => call(owner, channel('b', room.id) + '/read', { through: id }, 'PUT')
  expect((await read(inDefault.id)).changed).toBe(0)
  expect((await call(owner, channel('b') + '/read', { through: first.id }, 'PUT')).changed).toBe(0)
  expect((await call(owner, '/b/channels')).items.map((m) => m.unread)).toEqual([1, 3])
  expect(await call(owner, '?selected=b')).toMatchObject({ selected: { unread: 4 } })
  const both = await Promise.all([read(second.id), read(first.id)])
  expect(both[0].changed + both[1].changed).toBe(2)
  expect((await read(first.id)).changed).toBe(0)
  expect((await call(owner, '/b/channels')).items.map((m) => m.unread)).toEqual([1, 1])
  expect((await read(third.id)).changed).toBe(1)
  expect((await call(viewer, '/b/channels')).items.map((m) => m.unread)).toEqual([0, 1])
  expect(
    await site.client`SELECT id FROM notification_entries WHERE resource_id=${third.id}`,
  ).toHaveLength(0)
})

it('resolves only live local references and notifies real reply/mention targets once', async () => {
  const path = history('c')
  const parent = await call(viewer, path, send('parent'))
  const reference = { pageId: 'page', nodeId: 'node' }
  for (const invalid of [{ pageId: 'other' }, { pageId: 'page', nodeId: 'private' }]) {
    await call(owner, path, { ...send('invalid'), reference: invalid }, 'POST', 404)
  }
  await call(owner, path, { ...send('invalid'), mentionUserIds: [outsider.id] }, 'POST', 404)
  const input = {
    ...send('reply'),
    replyToId: parent.id,
    reference,
    mentionUserIds: [viewer.id, owner.id, editor.id],
  }
  const response = await call(owner, path, input)
  expect(response).toMatchObject({
    replyToId: parent.id,
    reference,
    mentionUserIds: input.mentionUserIds,
    mentions: [{ name: 'Viewer' }, { name: 'Owner' }, { name: 'Editor' }],
  })
  expect(await call(owner, path, input)).toEqual(response)
  await call(owner, path, { ...input, replyToId: undefined }, 'POST', 409)
  await call(owner, path, { ...input, mentionUserIds: [editor.id] }, 'POST', 409)
  const entries =
    await site.client`SELECT recipient_id,kind FROM notification_entries WHERE resource_id=${response.id} ORDER BY kind`
  expect(entries).toEqual([
    { recipient_id: editor.id, kind: 'project.mention' },
    { recipient_id: viewer.id, kind: 'project.reply' },
  ])
  await call(viewer, channel('c') + '/read', { through: response.id }, 'PUT')
  expect(
    await site.client`SELECT id FROM notification_entries WHERE resource_id=${response.id} AND read_at IS NULL`,
  ).toHaveLength(2)
  await site.client`DELETE FROM studio_reference_placements WHERE project_id='c'`
  expect((await call(viewer, path)).items.at(-1)).toMatchObject({ reference: null })
  await call(viewer, path + '/' + parent.id, undefined, 'DELETE')
  expect(
    await site.client`SELECT kind FROM notification_entries WHERE resource_id=${response.id}`,
  ).toEqual([{ kind: 'project.mention' }])
  await call(owner, path + '/' + response.id, undefined, 'DELETE')
  expect(
    await site.client`SELECT id FROM notification_entries WHERE resource_id=${response.id}`,
  ).toHaveLength(0)
})

it('updates the projected preview and clears targets without coupling read state to the inbox', async () => {
  const inbox = '/api/v1/notification-center'
  const entries = async () => {
    const response = await site.app.request(origin + inbox, {
      headers: { origin, cookie: viewer.cookie },
    })
    expect(response.status).toBe(200)
    return (await response.json()) as {
      items: {
        id: string
        preview: string
        read: boolean
        target: { messageId: string; channelName: string }
      }[]
    }
  }
  const room = await call(editor, '/c/channels', { name: 'Scene' })
  const path = history('c', room.id)
  const item = await call(owner, path, { ...send('text'), mentionUserIds: [viewer.id] })
  const first = (await entries()).items.find((e) => e.target.messageId === item.id)!
  expect(first).toMatchObject({ read: false, preview: 'text', target: { channelName: 'Scene' } })
  await call(owner, path + '/' + item.id, { revision: 1, content: 'revised' }, 'PATCH')
  await call(editor, channel('c', room.id), { name: 'New scene' }, 'PATCH')
  expect((await entries()).items.find((e) => e.id === first.id)).toMatchObject({
    preview: 'revised',
    read: false,
    target: { channelName: 'New scene' },
  })
  const read = await site.app.request(origin + inbox + '/' + first.id + '/read', {
    method: 'PUT',
    headers: { origin, cookie: viewer.cookie, 'content-type': 'application/json' },
    body: '{}',
  })
  expect(read.status).toBe(200)
  expect((await call(viewer, '/c/channels')).items.find((c) => c.id === room.id)?.unread).toBe(1)
  await call(editor, channel('c', room.id), undefined, 'DELETE')
  expect((await entries()).items.some((e) => e.id === first.id)).toBe(false)
  expect(
    await site.client`SELECT id FROM notification_entries WHERE resource_id=${item.id}`,
  ).toHaveLength(0)
})

it('serializes edits and retracts without leaking text through retries, reactions or other channels', async () => {
  const path = history('d')
  const input = send('withdraw me')
  const original = await call(viewer, path, input)
  const target = path + '/' + original.id
  const reaction = target + '/reactions/' + encodeURIComponent('❤️')
  await call(editor, target, { revision: 1, content: 'forged' }, 'PATCH', 403)
  await call(editor, target, undefined, 'DELETE', 403)
  await call(owner, history('e') + '/' + original.id, undefined, 'DELETE', 404)
  await call(
    owner,
    history('e') + '/' + original.id + '/reactions/' + encodeURIComponent('👍'),
    undefined,
    'PUT',
    404,
  )
  const edited = await call(viewer, target, { revision: 1, content: 'edited' }, 'PATCH')
  expect(edited).toMatchObject({ revision: 2, editedAt: expect.any(String), content: 'edited' })
  await call(viewer, target, { revision: 1, content: 'stale' }, 'PATCH', 409)
  expect(await call(viewer, path, input)).toEqual(edited)
  for (let n = 0; n < 2; n++)
    expect(await call(editor, reaction, undefined, 'PUT')).toMatchObject({
      reactions: [{ emoji: '❤️', count: 1, mine: true }],
    })
  expect((await call(owner, path)).items[0]).toMatchObject({
    reactions: [{ count: 1, mine: false }],
  })
  expect(await call(viewer, reaction, undefined, 'PUT')).toMatchObject({
    reactions: [{ count: 2, mine: true }],
  })
  expect(await call(editor, reaction, undefined, 'DELETE')).toMatchObject({
    reactions: [{ count: 1, mine: false }],
  })
  const tombstone = await call(owner, target, undefined, 'DELETE')
  expect(tombstone).toMatchObject({
    content: '',
    revision: 3,
    deleted: true,
    editedAt: null,
    reactions: [],
  })
  expect(await call(viewer, path, input)).toEqual(tombstone)
  expect(await call(viewer, target, undefined, 'DELETE')).toEqual(tombstone)
  await call(viewer, path, { ...input, content: 'retry mismatch' }, 'POST', 409)
  await call(viewer, target, { content: 'restore', revision: 3 }, 'PATCH', 404)
  await call(viewer, reaction, undefined, 'PUT', 404)
  await call(owner, path, { ...send('invalid'), replyToId: original.id }, 'POST', 404)
  expect((await call(editor, '/d/channels')).items[0]?.unread).toBe(0)
  expect(
    JSON.stringify(await site.client`SELECT * FROM messages WHERE id=${original.id}::uuid`),
  ).not.toContain(input.content)
})

it('walks in both directions without using wall-clock timestamps or other project cursors', async () => {
  const path = history('e')
  await call(viewer, path, send('first'))
  await site.client`INSERT INTO messages(channel_id,author_id,project_request_id,content,project_position,created_at)
    SELECT c.id,${viewer.id}::uuid,gen_random_uuid(),n::text,n,'2001-01-01'::timestamptz
    FROM channels c CROSS JOIN generate_series(2,110) n WHERE c.project_key='e'`
  const recent = await call(owner, path)
  expect(recent.items).toHaveLength(50)
  expect(recent.items[0]!.content).toBe('61')
  expect(recent.nextAfter).toBeNull()
  const earlier = await call(owner, path + '?before=' + recent.nextCursor)
  expect(earlier.items[0]!.content).toBe('11')
  expect((await call(owner, path + '?after=' + earlier.nextAfter)).items).toEqual(recent.items)
  const around = await call(owner, path + '?around=' + recent.nextCursor)
  expect(around.items[25]?.content).toBe('61')
  expect(around.nextCursor).toBeTruthy()
  expect(around.nextAfter).toBeTruthy()
  expect((await call(owner, path + '?before=' + earlier.nextCursor)).items).toHaveLength(10)
  await call(
    viewer,
    path + '?before=' + earlier.nextCursor + '&after=' + recent.nextCursor,
    undefined,
    'GET',
    400,
  )
})

it('applies project revocation to every channel, roster and mutation immediately', async () => {
  await site.client`INSERT INTO platform_memberships VALUES('team',${outsider.id},'editor')`
  const room = await call(outsider, '/f/channels', { name: 'Restricted' })
  const path = history('f', room.id)
  const message = await call(outsider, path, send('was visible'))
  await site.client`DELETE FROM platform_memberships WHERE user_id=${outsider.id}`
  await call(outsider, path, undefined, 'GET', 404)
  await call(outsider, path, send('blocked'), 'POST', 404)
  await call(outsider, path + '/' + message.id, undefined, 'DELETE', 404)
  await call(outsider, channel('f', room.id) + '/read', { through: message.id }, 'PUT', 404)
  await call(outsider, '/f/members', undefined, 'GET', 404)
  await call(outsider, '/f/channels', undefined, 'GET', 404)
  await site.client`UPDATE studio_projects SET status='archived' WHERE id='f'`
  await call(owner, path, undefined, 'GET', 404)
})

it('serializes competing administrators and does not count archived channels against the limit', async () => {
  const initial = await call(owner, '/g/channels', { name: 'Topic' })
  await site.client`INSERT INTO channels(id,kind,project_key,project_channel_key,name,position,is_private)
    SELECT id,'project','g',id::text,'Topic '||i,i,true FROM (
      SELECT gen_random_uuid() AS id, i FROM generate_series(2,98) i
    ) numbered`
  const responses = await Promise.all(
    [owner, editor].map((person, i) =>
      site.app.request(origin + base + '/g/channels', {
        method: 'POST',
        headers: { origin, cookie: person.cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Final ' + i }),
      }),
    ),
  )
  expect(responses.map((r) => r.status).sort()).toEqual([200, 409])
  expect(await responses.find((r) => r.status === 409)!.json()).toEqual({
    code: 'CHANNEL_LIMIT_REACHED',
  })
  expect((await call(owner, '/g/channels')).items).toHaveLength(100)
  await call(owner, channel('g', initial.id), undefined, 'DELETE')
  await call(editor, '/g/channels', { name: 'Replacement' })
  expect((await call(owner, '/g/channels')).items).toHaveLength(100)
})

it('localizes failed writes and never records an invalid anchor as a real message or receipt', async ({
  onTestFinished,
}) => {
  const path = history('h')
  const { signals, stop } = await observeProjectHints(site.client)
  onTestFinished(stop)
  await call(owner, path, { ...send('not stored'), reference: { pageId: 'missing' } }, 'POST', 404)
  expect(await site.client`SELECT id FROM channels WHERE project_key='h'`).toHaveLength(0)
  expect(signals).toEqual([])
  const viewerRequest = send('first')
  const item = await call(viewer, path, viewerRequest)
  const maliciousOrigin = await site.app.request(origin + base + path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://other.example',
      cookie: owner.cookie,
    },
    body: JSON.stringify(send('not authorized')),
  })
  expect(maliciousOrigin.status).toBe(403)
  expect((await call(owner, path)).items.map((m) => m.id)).toEqual([item.id])
})
