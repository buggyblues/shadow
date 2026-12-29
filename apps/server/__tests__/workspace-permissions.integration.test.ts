import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { afterEach, expect, it, vi } from 'vitest'
import { installWorkspaceAccounting } from './fixtures/workspace-accounting'

process.env.JWT_SECRET ??= 'workspace-permissions-test'
const { accountFixture } = await import('./fixtures/account-site')
const { createSandboxWorkspaceHandler, workspaceUsers } = await import(
  '../src/modules/storage/routes/sandbox-workspace.handler'
)
const { createSandboxJobHandler } = await import(
  '../src/modules/compute/routes/sandbox-job.handler'
)
const { createComputerControlHandler } = await import(
  '../src/modules/compute/routes/computer-control.handler'
)
const { createHostingHandler } = await import(
  '../src/modules/agents/routes/harness-hosting.handler'
)
const { platformAccounts } = await import('../src/middleware/platform-account')

afterEach(() => vi.unstubAllEnvs())

it('merges only nonempty storage and legacy sandbox grants', () => {
  expect([...workspaceUsers(' , ', '')]).toEqual([])
  expect([...workspaceUsers('a,b', ' b, c ,')]).toEqual(['a', 'b', 'c'])
  expect([...workspaceUsers('', 'c')]).toEqual(['c'])
})

it('allows private storage with a live first-party session without granting execution', async () => {
  const origin = 'https://api.localhost'
  const site = await accountFixture(origin, [
    'sandbox_snapshots',
    'cloud_harness_checkpoints',
    'cloud_sandbox_jobs',
    'cloud_hostings',
  ])
  try {
    await installWorkspaceAccounting(site.client)
    const create = async () => {
      const response = await site.app.request(origin + '/api/auth/sign-up/email', {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Workspace test',
          email: randomUUID() + '@example.test',
          password: randomUUID(),
        }),
      })
      expect(response.status).toBe(200)
      const { user } = (await response.json()) as { user: { id: string } }
      return { id: user.id, cookie: response.headers.get('set-cookie')!.split(';')[0]! }
    }
    const owner = await create()
    const peer = await create()
    const other = await create()
    vi.stubEnv('SHADOW_WORKSPACE_BUCKET', '')
    vi.stubEnv('SHADOW_SANDBOX_USERS', '')
    vi.stubEnv('SHADOW_HARNESS_USERS', '')
    vi.stubEnv('SHADOW_WORKSPACE_USERS', owner.id + ',' + peer.id)
    const app = new Hono()
    app.use('/api/*', platformAccounts(site.db, site.site))
    app.route('/api/cloud/sandbox-workspaces', createSandboxWorkspaceHandler(site.db))
    app.route('/api/cloud/sandbox-jobs', createSandboxJobHandler(site.db))
    app.route('/api/cloud/computers', createComputerControlHandler(site.db))
    app.route('/api/cloud/hostings', createHostingHandler(site.db))
    const call = (path: string, actor = owner, body?: object, source = origin) =>
      app.request(origin + '/api/cloud/' + path, {
        method: body ? 'POST' : 'GET',
        headers: { cookie: actor.cookie, origin: source, 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      })
    const root = 'sandbox-workspaces'
    const input = { name: 'QA', files: [{ name: 'docs/hello.txt', content: 'hello' }] }
    expect((await call(root, owner, input, 'https://other.localhost')).status).toBe(403)
    const created = await call(root, owner, input)
    expect(created.status).toBe(201)
    const { workspaceId } = (await created.json()) as { workspaceId: string }
    const path = root + '/' + workspaceId
    expect(await (await call(path)).json()).toMatchObject({ revision: 1, ...input })
    expect((await call(path, peer)).status).toBe(404)
    expect((await call(root, other)).status).toBe(403)
    expect((await call('sandbox-jobs', owner, { task: 'text-stats', input: 'test' })).status).toBe(
      403,
    )
    expect((await call('computers')).status).toBe(403)
    expect((await call('hostings')).status).toBe(403)
    const edit = (revision: number, change: object, actor = owner) =>
      call(path + '/paths', actor, { revision, change })
    const folder = { action: 'mkdir', path: '旅行/草图' }
    expect((await edit(1, folder, peer)).status).toBe(404)
    expect((await edit(1, folder, other)).status).toBe(403)
    expect(
      (
        await call(
          path + '/paths',
          owner,
          { revision: 1, change: folder },
          'https://other.localhost',
        )
      ).status,
    ).toBe(403)
    expect((await edit(1, { ...folder, path: '../wrong' })).status).toBe(400)
    const race = await Promise.all([edit(1, folder), edit(1, folder)])
    expect(race.map((response) => response.status).sort()).toEqual([200, 409])
    const read = async () =>
      (await (await call(path)).json()) as {
        fileTree: { folders: string[]; trash: { path: string; id: string }[] }
        revision: number
        files: { name: string; content: string }[]
      }
    expect((await read()).fileTree.folders).toEqual(['旅行/草图'])
    const copy = { action: 'copy', entries: [{ path: 'docs', target: '旅行/草图/副本' }] }
    expect((await edit(2, copy)).status).toBe(200)
    expect((await edit(3, copy)).status).toBe(409)
    expect(
      (
        await edit(3, {
          action: 'move',
          entries: [
            { path: 'docs', target: '计划' },
            { path: '缺失', target: '其他' },
          ],
        })
      ).status,
    ).toBe(404)
    expect(
      (await edit(3, { action: 'move', entries: [{ path: 'docs', target: 'docs/child' }] })).status,
    ).toBe(409)
    expect((await read()).revision).toBe(3)
    expect(
      (
        await edit(3, {
          action: 'move',
          entries: [{ path: 'docs/hello.txt', target: 'notes.txt' }],
        })
      ).status,
    ).toBe(200)
    expect((await edit(4, { action: 'trash', paths: ['旅行', 'notes.txt'] })).status).toBe(200)
    const trashed = await read()
    expect(trashed.files).toEqual([])
    expect(trashed.fileTree.folders).toEqual(['docs'])
    const ids = trashed.fileTree.trash.map((r) => r.id)
    expect(ids).toHaveLength(2)
    expect((await edit(5, { action: 'restore', ids }, peer)).status).toBe(404)
    expect((await edit(5, { action: 'restore', ids: [ids[0], randomUUID()] })).status).toBe(404)
    expect((await edit(5, { action: 'restore', ids: [ids[0]] })).status).toBe(200)
    expect((await read()).files).toEqual([{ name: '旅行/草图/副本/hello.txt', content: 'hello' }])
    expect(
      (
        await edit(6, {
          action: 'copy',
          entries: [{ path: '旅行/草图/副本/hello.txt', target: 'notes.txt' }],
        })
      ).status,
    ).toBe(200)
    expect((await edit(7, { action: 'restore', ids: [ids[1]] })).status).toBe(409)
    expect((await read()).revision).toBe(7)
    expect((await edit(7, { action: 'clear', ids: [ids[1]] })).status).toBe(200)
    expect((await read()).fileTree.trash).toEqual([])
    expect((await call(path + '?revision=1')).status).toBe(200)
    const out = await site.app.request(origin + '/api/auth/sign-out', {
      method: 'POST',
      headers: { cookie: owner.cookie, origin, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(out.status).toBe(200)
    expect((await call(path)).status).toBe(401)
  } finally {
    await site.close()
  }
})
