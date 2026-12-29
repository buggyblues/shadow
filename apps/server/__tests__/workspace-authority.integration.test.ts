import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { inArray, eq } from 'drizzle-orm'
import postgres from 'postgres'
import { Hono } from 'hono'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createAppContainer } from '../src/bootstrap/services'
import { db } from '../src/db'
import { servers, users, channels } from '../src/db/schema'
import { createCredentialMiddleware } from '../src/middleware/auth.middleware'
import { createWorkspaceHandler } from '../src/modules/storage/routes/workspace.handler'
import {
  createMediaHandler,
  createSignedMediaHandler,
} from '../src/modules/storage/routes/media.handler'

describe.runIf(process.env.DATABASE_URL)('Space file authorities', () => {
  const c = createAppContainer(db)
  const app = new Hono()
  app.use('*', createCredentialMiddleware(c))
  app.onError((error, ctx) =>
    ctx.json(
      { code: (error as { code?: string }).code, message: error.message },
      ((error as { status?: number }).status ?? 500) as 400,
    ),
  )
  app.route('/api', createWorkspaceHandler(c))
  app.route('/api', createSignedMediaHandler(c))
  app.route('/api/media', createMediaHandler(c))
  const people: string[] = [],
    spaces: string[] = []
  let space: string, other: string, workspaceId: string
  type Login = { id: string; token: string }
  let owner: Login, member: Login
  async function login() {
    const name = 'files' + randomUUID().slice(0, 11)
    const user = (await c
      .resolve('userDao')
      .create({ email: name + '@example.test', username: name, passwordHash: 'unused' }))!
    people.push(user.id)
    return {
      id: user.id,
      token: (await c.resolve('accountCredentials').createSessionTokens(user)).accessToken,
    }
  }
  async function make() {
    const dao = c.resolve('serverDao')
    const server = (await dao.create({ name: randomUUID(), ownerId: owner.id }))!
    spaces.push(server.id)
    await dao.addMember(server.id, owner.id, 'owner')
    await dao.addMember(server.id, member.id, 'member')
    return server.id
  }
  async function call(
    actor: Login,
    path: string,
    method = 'GET',
    body?: unknown,
    status = 200,
    server = space,
  ) {
    const response = await app.request(
      path.startsWith('/api/') ? path : '/api/servers/' + server + '/workspace' + path,
      {
        method,
        headers: {
          Authorization: 'Bearer ' + actor.token,
          ...(body instanceof FormData ? {} : { 'content-type': 'application/json' }),
        },
        body:
          body instanceof FormData ? body : body !== undefined ? JSON.stringify(body) : undefined,
      },
    )
    const text = await response.text()
    expect(response.status, text.slice(0, 128)).toBe(status)
    return JSON.parse(text)
  }
  beforeAll(async () => {
    owner = await login()
    member = await login()
    space = await make()
    other = await make()
    workspaceId = (await call(owner, '')).id
  })
  afterAll(async () => {
    if (spaces.length) await db.delete(servers).where(inArray(servers.id, spaces))
    if (people.length) await db.delete(users).where(inArray(users.id, people))
  })

  it('serializes concurrent creation and computes descendant paths from the original Unicode path exactly once', async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, () => call(owner, '', 'GET', undefined, 200, other)),
    )
    expect(new Set(results.map((x) => x.id)).size).toBe(1)
    const dirs = await Promise.all(
      Array.from({ length: 5 }, () => call(owner, '/folders', 'POST', { name: '%_📁' }, 201)),
    )
    expect(new Set(dirs.map((x) => x.path)).size).toBe(5)
    const [from, to] = dirs
    const file = await call(owner, '/files', 'POST', { parentId: from.id, name: '作品' }, 201)
    const moved = await call(owner, '/folders/' + from.id, 'PATCH', {
      parentId: to.id,
      name: '新目录',
    })
    expect(moved.path).toBe(to.path + '/新目录')
    expect((await call(member, '/files/' + file.id)).path).toBe(moved.path + '/作品')
    await call(
      owner,
      '/nodes/paste',
      'POST',
      { mode: 'cut', sourceWorkspaceId: workspaceId, nodeIds: [to.id], targetParentId: from.id },
      400,
    )
    const cross = await call(
      owner,
      '/nodes/paste',
      'POST',
      { mode: 'copy', sourceWorkspaceId: workspaceId, nodeIds: [to.id] },
      200,
      other,
    )
    const copy = await call(
      member,
      '/files/' + cross.createdFileIds[0],
      'GET',
      undefined,
      200,
      other,
    )
    expect(copy.flags.access).toEqual({ scope: 'server', serverId: other })
    expect(copy.parentId).toBe(cross.createdFolderIds[1])
  })
  it('rechecks original channel membership for old public files and rolls back recursive copies and batches', async () => {
    const source = (await c
      .resolve('channelDao')
      .create({ name: 'files', serverId: space, isPrivate: false }))!
    const root = await call(member, '/folders', 'POST', { name: 'group' }, 201)
    const file = (await c.resolve('workspaceService').createFile(workspaceId, {
      parentId: root.id,
      name: 'sample.txt',
      metadata: {
        source: 'channel_message_attachment',
        channelId: source.id,
        messageId: randomUUID(),
        access: { scope: 'server', serverId: space },
      },
    }))!
    const path = '/files/' + file.id
    await call(member, path)
    const updated = await call(member, path, 'PATCH', {
      metadata: { access: { scope: 'server', serverId: other }, channelId: randomUUID() },
    })
    expect(updated.flags).toMatchObject({
      source: 'channel_message_attachment',
      channelId: source.id,
      access: { scope: 'server', serverId: space },
    })
    await db.update(channels).set({ isPrivate: true }).where(eq(channels.id, source.id))
    await call(member, path, 'GET', undefined, 404)
    await call(member, '/folders/' + root.id, 'DELETE', undefined, 404)
    const before = await call(member, '/tree')
    await call(
      member,
      '/nodes/paste',
      'POST',
      { mode: 'copy', sourceWorkspaceId: workspaceId, nodeIds: [root.id] },
      404,
    )
    await call(
      member,
      '/commands',
      'POST',
      {
        commands: [
          { action: 'create-file', name: 'transient' },
          { action: 'rename-folder', folderId: root.id, name: 'hidden' },
        ],
      },
      404,
    )
    expect(await call(member, '/tree')).toEqual(before)
    await c.resolve('channelMemberDao').add(source.id, member.id)
    await call(member, path)
    await call(
      member,
      '/nodes/paste',
      'POST',
      { mode: 'cut', sourceWorkspaceId: workspaceId, nodeIds: [root.id] },
      403,
      other,
    )
    await c.resolve('channelMemberDao').remove(source.id, member.id)
    await call(member, path, 'GET', undefined, 404)
    await call(owner, path)
    await c.resolve('channelDao').delete(source.id)
    await call(owner, path, 'GET', undefined, 404)
  })

  it.runIf(process.env.SHADOW_TEST_OBJECT_STORE === '1')(
    'only accepts owned uploads and the versions already bound to that file',
    async () => {
      async function upload(text: string) {
        const form = new FormData()
        form.set('file', new File([text], 'sample.txt', { type: 'text/plain' }))
        return call(owner, '/api/media/upload', 'POST', form, 201)
      }
      const old = await upload('previous'),
        current = await upload('new')
      const file = await call(owner, '/files', 'POST', { name: 'text', contentRef: old.url }, 201)
      const path = '/files/' + file.id
      await call(member, '/files', 'POST', { name: 'denied', contentRef: current.url }, 403)
      await call(
        member,
        path,
        'PATCH',
        { metadata: { versions: [{ contentRef: current.signedUrl }] } },
        403,
      )
      await call(
        member,
        '/commands',
        'POST',
        { commands: [{ action: 'update-file', fileId: file.id, contentRef: current.url }] },
        403,
      )
      await call(owner, path, 'PATCH', {
        contentRef: current.url,
        metadata: { versions: [{ contentRef: old.url }] },
      })
      await call(member, path, 'PATCH', {
        contentRef: old.url,
        metadata: { versions: [{ contentRef: current.url }] },
      })
      const grant = await call(
        member,
        path + '/media-url?contentRef=' + encodeURIComponent(current.url),
      )
      const result = await app.request(grant.url)
      expect(result.status).toBe(200)
      expect(await result.text()).toBe('new')
      const direct = new FormData()
      direct.set('file', new File(['upload'], 'new.txt', { type: 'text/plain' }))
      const uploaded = await call(member, '/upload', 'POST', direct, 201)
      expect(uploaded.flags.access).toEqual({ scope: 'server', serverId: space })
    },
  )

  it('merges historical duplicate workspaces without changing node IDs or losing version metadata', async () => {
    const name = 'ws_' + randomUUID().replaceAll('-', '')
    const query = postgres(process.env.DATABASE_URL!, { max: 1, connection: { search_path: name } })
    const first = randomUUID(),
      second = randomUUID(),
      root = randomUUID(),
      file = randomUUID()
    try {
      await query.unsafe('CREATE SCHEMA ' + name)
      await query.unsafe(
        'CREATE TABLE users(id uuid PRIMARY KEY); CREATE TABLE workspaces(LIKE public.workspaces INCLUDING DEFAULTS); CREATE TABLE workspace_nodes(LIKE public.workspace_nodes INCLUDING DEFAULTS)',
      )
      await query`insert into workspaces(id,server_id,name,created_at) values (${first},${space},'first',now()-interval '1 day'),(${second},${space},'extra',now())`
      await query`insert into workspace_nodes(id,workspace_id,parent_id,kind,name,path,flags) values
        (${root},${second},null,'dir','draft','/draft',null),(${file},${second},${root},'file','image','/draft/image','{"versions":[{"contentRef":"old"}]}')`
      const sql = await readFile(
        new URL('../src/db/migrations/0199_space_workspace_origins.sql', import.meta.url),
        'utf8',
      )
      await query.begin(async (tx) => {
        for (const statement of sql.split('--> statement-breakpoint')) await tx.unsafe(statement)
      })
      const [record] = await query`select * from workspace_recoveries`
      expect(record).toMatchObject({
        source_id: second,
        workspace_id: first,
        source_record: { id: second, name: 'extra' },
      })
      expect(await query`select id from workspaces`).toMatchObject([{ id: first }])
      expect((await query`select * from workspace_nodes where id=${root}`)[0]?.parent_id).toBe(
        record!.folder_id,
      )
      expect((await query`select * from workspace_nodes where id=${file}`)[0]).toMatchObject({
        workspace_id: first,
        parent_id: root,
        path: '/Recovered-' + second + '/draft/image',
        flags: { versions: [{ contentRef: 'old' }] },
      })
    } finally {
      await query.unsafe('DROP SCHEMA IF EXISTS ' + name + ' CASCADE')
      await query.end()
    }
  })
})
