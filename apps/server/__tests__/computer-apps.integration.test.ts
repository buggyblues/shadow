import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { afterEach, expect, it, vi } from 'vitest'
import type { AppRuntime } from '../src/modules/applications/services/computer-app-runtime'

process.env.JWT_SECRET ??= 'application-integration-test'
const { accountFixture } = await import('./fixtures/account-site')
const { platformAccounts } = await import('../src/middleware/platform-account')
const { createComputerControlHandler } = await import(
  '../src/modules/compute/routes/computer-control.handler'
)
const { appEdge } = await import('../src/modules/applications/services/computer-app-access')
const { dispatchApplication, reconcileOnlineApps } = await import(
  '../src/modules/applications/services/computer-app-dispatch'
)
const { AppProblem } = await import('../src/lib/computer-apps')
afterEach(() => vi.unstubAllEnvs())

it('pins individual files, reconciles a lost reply, scopes visits and revokes old links', async () => {
  const origin = 'https://studio.localhost'
  const fixture = await accountFixture(origin, [
    'sandbox_snapshots',
    'cloud_computers',
    'cloud_computer_apps',
    'cloud_app_visits',
    'cloud_app_receipts',
    'project_computers',
  ])
  const { db, client } = fixture
  try {
    async function login() {
      const res = await fixture.app.request(origin + '/api/auth/sign-up/email', {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Application test',
          email: randomUUID() + '@example.test',
          password: randomUUID(),
        }),
      })
      expect(res.status).toBe(200)
      const { user } = (await res.json()) as { user: { id: string } }
      return { id: user.id, cookie: res.headers.get('set-cookie')!.split(';')[0]! }
    }
    const owner = await login(),
      peer = await login(),
      other = await login()
    vi.stubEnv('SHADOW_WORKSPACE_BUCKET', '')
    vi.stubEnv('SHADOW_APP_ENV_KEY', 'a'.repeat(64))
    vi.stubEnv('SHADOW_APP_DOMAIN', 'apps.localhost')
    vi.stubEnv('SHADOW_APP_CUSTOM_ZONES', 'example.net')
    for (const grant of ['SHADOW_SANDBOX_USERS', 'SHADOW_SANDBOX_CODE_USERS', 'SHADOW_APP_USERS'])
      vi.stubEnv(grant, owner.id + ',' + other.id)
    const pc = randomUUID(),
      ws = randomUUID(),
      secret = randomUUID()
    await client`insert into sandbox_snapshots(user_id,workspace_id,name,revision,files)
    values(${owner.id},${ws},'Workshop',1,${JSON.stringify([
      { name: 'index.html', content: 'Hello' },
      { name: 's.js', content: 'world' },
      { name: 'private.txt', content: 'personal' },
    ])})`
    await client`insert into cloud_computers(id,user_id,public_id,workspace_id,request_key,request_digest) values(${pc},${owner.id},${pc},${ws},${randomUUID()},${'a'.repeat(64)})`
    await client`create table studio_service_access_v1(actor_id text, project_key text, name text)`
    await client`insert into studio_service_access_v1 values(${owner.id},'p','Design'),(${peer.id},'p','Design')`
    await client`insert into project_computers(user_id,computer_id,project_key) values(${owner.id},${pc},'p')`

    const versions = new Map<string, number>()
    const attempts = new Set<string>()
    let interrupted = true
    let limit = 2
    const runtime: AppRuntime = {
      onlineLimit: async () => limit,
      zone: 'apps.localhost',
      origin: (host) => 'https://' + host,
      enabled: (user) => user !== peer.id,
      async call(user, id, op, body = {}) {
        expect(user).toBe(owner.id)
        const version = versions.get(id) ?? 0
        switch (op) {
          case 'deploy':
          case 'rollback': {
            if (!attempts.has(String(body.key))) {
              attempts.add(String(body.key))
              expect(version).toBe(body.version)
              if (op === 'deploy' && body.entry === 'index.html') {
                expect(body.files).toEqual({ 'index.html': 'Hello' })
                expect(body.environment).toEqual({ WELCOME: secret })
              }
              versions.set(id, version + 1)
              if (interrupted) {
                interrupted = false
                throw new AppProblem('runtime_unavailable', 503)
              }
            }
            return { version: versions.get(id) }
          }
          case 'get':
            return { ready: true, version, active: { version } }
          case 'request':
            expect(Object.keys(body).sort()).toEqual(['contentType', 'data', 'method', 'path'])
            return {
              status: 200,
              contentType: 'text/plain',
              data: Buffer.from('OK').toString('base64'),
              version,
            }
          case 'logs':
            return { logs: '[private environment]', version }
          default:
            return { ok: true, version }
        }
      },
    }
    const h = new Hono()
    h.use('/api/*', platformAccounts(db, fixture.site))
    h.route(
      '/api/cloud/computers',
      createComputerControlHandler(db, undefined, undefined, undefined, undefined, runtime),
    )
    const base = origin + '/api/cloud/computers/apps'
    const call = (path = '', data?: object, actor = owner, from = origin) =>
      h.request(base + path, {
        method: data ? 'POST' : 'GET',
        headers: { cookie: actor.cookie, origin: from, 'content-type': 'application/json' },
        body: data ? JSON.stringify(data) : undefined,
      })
    const post = async (path: string, data: object, status = 202, actor = owner) => {
      const r = await call(path, { requestId: randomUUID(), ...data }, actor)
      const body = (await r.json()) as { id: string; generation: number; replayed: boolean }
      expect({ body, status: r.status }).toMatchObject({ status })
      return body
    }
    const common = { computerId: pc, revision: 1, entry: 'index.html', name: 'Guide' }
    const input = { ...common, requestId: randomUUID(), env: { WELCOME: secret } }
    expect((await call('', input, owner, 'https://apps.localhost')).status).toBe(403)
    expect((await h.request(base)).status).toBe(401)
    await post('', input, 404, other)
    await post('', { ...common, env: { NODE_OPTIONS: 'x' } }, 400)
    await post('', { ...common, include: ['.env'] }, 400)
    await post('', { ...common, include: ['unknown.txt'] }, 400)
    await post('', { ...common, revision: 2 }, 409)
    await post('', { ...common, access: { scope: 'project', projectId: 'other' } }, 403)
    await post('', { ...common, access: { scope: 'public' } }, 400)
    await post('', { ...common, cpu: 4096, tenant: 'other' }, 400)
    const [a, retry, b] = await Promise.all([
      post('', input),
      post('', input),
      post('', { ...common, name: 'API', entry: 's.js' }),
    ])
    expect(a.id).toBe(retry.id)
    expect(a.replayed).not.toBe(retry.replayed)
    expect(b.id).not.toBe(a.id)
    await post('', { ...input, name: 'different' }, 409)
    await post('', { ...common, name: 'GUIDE' }, 409)
    await post('', { ...common, name: 'Overflow' }, 429)
    expect((await post('', input)).replayed).toBe(true)
    const path = '/' + a.id
    expect((await call(path, undefined, other)).status).toBe(404)
    expect((await call(path, undefined, peer)).status).toBe(403)
    await post(path, { action: 'stop', generation: 1, confirm: a.id }, 404, other)
    const read = async (p = path) => (await call(p)).json()
    expect(await read('?limit=1&q=gui')).toMatchObject({
      total: 1,
      items: [{ id: a.id, phase: 'publishing' }],
    })
    expect(await read('/projects/' + pc)).toEqual({ items: [{ id: 'p', name: 'Design' }] })
    expect(await read('/projects/' + pc + '?q=unknown')).toEqual({ items: [] })
    expect(await read('/projects/' + pc + '?q=deSi')).toEqual({
      items: [{ id: 'p', name: 'Design' }],
    })
    const raw = await client`select pending from cloud_computer_apps where id=${a.id}`
    expect(JSON.stringify(raw)).not.toContain(secret)
    expect(JSON.stringify(raw)).not.toContain('personal')
    const worker = (id: string) => dispatchApplication(db, runtime, () => true, id)
    await worker(a.id)
    expect(await read()).toMatchObject({ phase: 'publishing', issue: 'runtime_unavailable' })
    await Promise.all([worker(a.id), worker(a.id), worker(b.id)])
    expect(await read()).toMatchObject({
      scope: 'private',
      phase: 'online',
      generation: 1,
      active: { version: 1 },
      envKeys: ['WELCOME'],
    })
    expect(attempts.size).toBe(2)
    expect(JSON.stringify(await read(''))).not.toContain(secret)
    expect(await read(path + '/logs')).toMatchObject({ private: true, output: '' })
    const edge = appEdge(db, runtime, () => true)
    const root = (id: string) => 'https://app-' + id + '.apps.localhost'
    const visit = (id: string, cookie = '', init: RequestInit = {}) =>
      edge(new Request(root(id), { headers: { cookie }, ...init }))
    const open = async (actor = owner, isolated = false) => {
      const res = await call(path + '/open', isolated ? {} : undefined, actor)
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toContain('no-store')
      const proof = isolated
        ? await res.json().then((body: { origin: string; ticket: string }) => {
            expect(body).toEqual({
              origin: root(a.id),
              ticket: expect.stringMatching(/^[a-zA-Z0-9_-]{43}$/),
            })
            return body.ticket
          })
        : /name="ticket" value="([^"]+)"/.exec(await res.text())![1]!
      const exchange = (id: string) =>
        edge(
          new Request(root(id) + '/_ninoid/open', {
            method: 'POST',
            body: new URLSearchParams({ ticket: proof }),
          }),
        )
      expect((await exchange(b.id)).status).toBe(404)
      const next = await exchange(a.id)
      expect(next.status).toBe(303)
      expect((await exchange(a.id)).status).toBe(404)
      const header = next.headers.get('set-cookie')!
      expect(header).toContain('HttpOnly')
      expect(header).toContain('Secure')
      expect(header).not.toContain('Domain=')
      return header.split(';')[0]!
    }
    expect((await visit(a.id)).status).toBe(404)
    expect((await call(path + '/open', undefined, peer)).status).toBe(404)
    expect((await call(path + '/open', {}, peer)).status).toBe(404)
    expect((await call(path + '/open', {}, owner, root(b.id))).status).toBe(403)
    expect((await call(path + '/open', { origin: root(b.id) })).status).toBe(400)
    const isolated = await open(owner, true)
    expect((await visit(a.id, isolated)).status).toBe(200)
    const ticket = await open()
    expect(await (await visit(a.id, ticket)).text()).toBe('OK')
    expect((await visit(b.id, ticket)).status).toBe(404)
    expect(
      (await visit(a.id, '', { method: 'POST', headers: { origin: root(b.id), cookie: ticket } }))
        .status,
    ).toBe(403)
    await post(path, {
      action: 'access',
      generation: 1,
      access: { scope: 'project', projectId: 'p' },
    })
    expect((await visit(a.id, ticket)).status).toBe(404)
    expect((await visit(a.id, isolated)).status).toBe(404)
    expect((await call(path + '/open', {}, other)).status).toBe(404)
    const viewer = await open(peer, true)
    expect((await visit(a.id, viewer)).status).toBe(200)
    const revokeInFlight = appEdge(
      db,
      {
        ...runtime,
        call: async (...args) => {
          const result = await runtime.call(...args)
          await client`delete from studio_service_access_v1 where actor_id=${peer.id}`
          return result
        },
      },
      () => true,
    )
    const withheld = await revokeInFlight(new Request(root(a.id), { headers: { cookie: viewer } }))
    expect(withheld.status).toBe(404)
    expect(await withheld.text()).toBe('')
    expect((await visit(a.id, viewer)).status).toBe(404)
    await client`insert into studio_service_access_v1 values(${peer.id},'p','Design')`
    expect((await visit(a.id, viewer)).status).toBe(404)
    expect((await visit(a.id, await open(peer))).status).toBe(200)
    const upgrade = { action: 'publish', generation: 2, revision: 1, entry: 'index.html' }
    const race = await Promise.all([
      call(path, { ...upgrade, requestId: randomUUID() }),
      call(path, { ...upgrade, requestId: randomUUID() }),
    ])
    expect(race.map((r) => r.status).sort()).toEqual([202, 409])
    expect(await read()).toMatchObject({ serving: true, phase: 'publishing' })
    await worker(a.id)
    await post(path, { action: 'rollback', generation: 3, target: 1 })
    await worker(a.id)
    expect(await read()).toMatchObject({ version: 3, active: { version: 3, from: 1 } })
    await post(path, {
      action: 'access',
      generation: 4,
      access: { scope: 'public', confirmPublic: true },
    })
    expect((await visit(a.id)).status).toBe(200)
    await post(path, { action: 'delete', generation: 5, confirm: a.id }, 409)
    await post(path, { action: 'stop', generation: 5, confirm: b.id }, 409)
    await post(path, { action: 'stop', generation: 5, confirm: a.id })
    expect((await visit(a.id)).status).toBe(404)
    await worker(a.id)
    await post(path, { action: 'start', generation: 6 })
    await worker(a.id)
    expect((await visit(a.id)).status).toBe(200)
    await post(path, { action: 'stop', generation: 7, confirm: a.id })
    await worker(a.id)
    await post(path, { action: 'delete', generation: 8, confirm: a.id })
    await worker(a.id)
    expect((await call(path)).status).toBe(404)
    expect(await post('', input)).toMatchObject({ replayed: true, id: a.id })
    expect(await read('')).toMatchObject({ total: 1, items: [{ id: b.id, phase: 'online' }] })
    // A verified domain can become an account alias before its previous TTL expires.
    const reserved = 'auth.example.net'
    await client`update cloud_computer_apps set alias=${reserved}, challenge='retired',verified_until=clock_timestamp()+interval '1 hour' where id=${b.id}`
    vi.stubEnv('SHADOW_ACCOUNT_ALIASES', 'https://' + reserved)
    const protectedOpen = await call('/' + b.id + '/open')
    expect(protectedOpen.status).toBe(200)
    const form = await protectedOpen.text()
    expect(form).toContain(root(b.id) + '/_ninoid/open')
    expect(form).not.toContain(reserved)
    expect((await edge(new Request('https://' + reserved))).status).toBe(404)
    await client`update cloud_computer_apps set alias=null,challenge=null,verified_until=null where id=${b.id}`
    const fresh = await post('', { ...common, entry: 's.js' })
    expect(fresh.id).not.toBe(a.id)
    await worker(fresh.id)
    await post('/' + b.id, { action: 'configure', generation: 1, env: { WELCOME: secret } })
    await worker(b.id)
    expect(await read('/' + b.id)).toMatchObject({
      active: { version: 2, from: 1 },
      envKeys: ['WELCOME'],
    })
    await post('/' + b.id, { action: 'configure', generation: 2, env: { WELCOME: null } })
    await worker(b.id)
    expect(await read('/' + b.id)).toMatchObject({ active: { version: 3, from: 2 }, envKeys: [] })
    const reconcile = async (reply: Awaited<ReturnType<AppRuntime['call']>>) => {
      await client`update cloud_computer_apps set check_at=null where id=${b.id}`
      await reconcileOnlineApps(db, { ...runtime, call: async () => reply })
    }
    await reconcile({ version: 3, active: { version: 3 }, ready: false })
    expect(await read('/' + b.id)).toMatchObject({ phase: 'online', issue: 'not_ready' })
    await reconcile({ version: 3, active: { version: 3 }, ready: true })
    expect(await read('/' + b.id)).toMatchObject({ phase: 'online', issue: null })
    await reconcile({ version: 4, latest: { state: 'failed' } })
    expect(await read('/' + b.id)).toMatchObject({ phase: 'online' })
    await reconcile({
      version: 3,
      active: null,
      latest: { state: 'failed', issue: 'restart_limit' },
    })
    expect(await read('/' + b.id)).toMatchObject({
      phase: 'offline',
      issue: 'restart_limit',
      generation: 4,
    })
    limit = 1
    await post('/' + b.id, { action: 'start', generation: 4 }, 429)
    limit = 2
    const recovery = await Promise.all([
      call('/' + b.id, { requestId: randomUUID(), action: 'start', generation: 4 }),
      call('', { ...common, name: 'Other', entry: 's.js', requestId: randomUUID() }),
    ])
    expect(recovery.map((r) => r.status).sort()).toEqual([202, 429])
  } finally {
    await fixture.close()
  }
})
