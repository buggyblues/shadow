import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { afterEach, expect, it, vi } from 'vitest'
import { createPlatformAccountHandler } from '../src/modules/identity/routes/platform-account.handler'
import { platformAccounts } from '../src/middleware/platform-account'
import { cloudGrants } from '../src/modules/compute/services/cloud-grants'
import { accountFixture } from './fixtures/account-site'

afterEach(() => vi.unstubAllEnvs())

it('keeps workspace, execution and hosting grants independent of account roles', () => {
  const storage = randomUUID(),
    sandbox = randomUUID(),
    host = randomUUID()
  vi.stubEnv('SHADOW_WORKSPACE_USERS', ' , ' + storage)
  vi.stubEnv('SHADOW_SANDBOX_CODE_USERS', [storage, sandbox, host].join(','))
  vi.stubEnv('SHADOW_ACCESS_USERS', [storage, sandbox].join(','))
  vi.stubEnv('SHADOW_ACCESS_ROUTES', '{}')
  vi.stubEnv('SHADOW_APP_DOMAIN', '')
  const { grants } = cloudGrants(sandbox, host)
  const none = {
    workspaces: false,
    sandbox: false,
    code: false,
    computers: false,
    launch: false,
    apps: false,
    harness: false,
  }
  expect(grants(randomUUID())).toEqual(none)
  expect(grants(storage)).toEqual({ ...none, workspaces: true })
  expect(grants(host)).toEqual({ ...none, harness: true })
  expect(grants(sandbox)).toEqual({
    ...none,
    workspaces: true,
    sandbox: true,
    computers: true,
    code: true,
  })
})

it('authorizes the current account and reports only live, routed, user-eligible workers', async () => {
  const origin = 'https://api.localhost'
  const site = await accountFixture(origin, ['cloud_access_nodes'])
  try {
    const create = async () => {
      const response = await site.app.request(origin + '/api/auth/sign-up/email', {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'QA',
          email: randomUUID() + '@example.test',
          password: randomUUID(),
        }),
      })
      expect(response.status).toBe(200)
      const { user } = (await response.json()) as { user: { id: string } }
      return { id: user.id, cookie: response.headers.get('set-cookie')!.split(';')[0]! }
    }
    const owner = await create(),
      peer = await create(),
      guest = await create()
    vi.stubEnv('SHADOW_WORKSPACE_USERS', peer.id)
    vi.stubEnv('SHADOW_SANDBOX_USERS', owner.id)
    vi.stubEnv('SHADOW_SANDBOX_CODE_USERS', owner.id)
    vi.stubEnv('SHADOW_ACCESS_USERS', owner.id)
    vi.stubEnv('SHADOW_WORKSPACE_BUCKET', 'testing-' + randomUUID())
    vi.stubEnv(
      'SHADOW_ACCESS_ROUTES',
      JSON.stringify({
        alpha: 'wss://alpha.localhost/access',
        beta: 'wss://beta.localhost/access',
      }),
    )
    vi.stubEnv('SHADOW_HARNESS_USERS', '')
    vi.stubEnv('SHADOW_APP_DOMAIN', '')
    const app = new Hono()
    app.use('/api/*', platformAccounts(site.db, site.site))
    app.route(
      '/',
      createPlatformAccountHandler(site.db, site.site, site.auth, () => {}),
    )
    const read = (cookie: string) =>
      app.request(origin + '/api/v1/me/permissions', { headers: { origin, cookie } })
    expect((await read('')).status).toBe(401)
    const privatePermissions = await read(guest.cookie)
    expect(privatePermissions.headers.get('cache-control')).toContain('no-store')
    expect(await privatePermissions.json()).toEqual({
      role: 'member',
      grants: {
        workspaces: false,
        computers: false,
        code: false,
        launch: false,
        sandbox: false,
        harness: false,
        apps: false,
      },
      computerWorkerOnline: false,
    })
    expect(await (await read(peer.cookie)).json()).toMatchObject({
      grants: { workspaces: true, computers: false, launch: false },
      computerWorkerOnline: false,
    })
    const other = JSON.stringify([peer.id]),
      allowed = JSON.stringify([owner.id])
    await site.client`insert into cloud_access_nodes(daemon,users_allowed,slots,cpu,memory_mib,disk_mib,expires_at) values
      ('alpha',${other}::text::jsonb,1,2,4096,4096,now()+interval '1 minute'),
      ('beta',${allowed}::text::jsonb,1,2,4096,4096,now()-interval '1 minute'),
      ('unrouted',${allowed}::text::jsonb,1,2,4096,4096,now()+interval '1 minute')`
    expect(await (await read(owner.cookie)).json()).toMatchObject({
      grants: { workspaces: true, computers: true, code: true, launch: true },
      computerWorkerOnline: false,
    })
    await site.client`update cloud_access_nodes set expires_at=now()+interval '1 minute' where daemon='beta'`
    expect(await (await read(owner.cookie)).json()).toEqual({
      role: 'member',
      grants: {
        workspaces: true,
        computers: true,
        code: true,
        launch: true,
        sandbox: true,
        harness: false,
        apps: false,
      },
      computerWorkerOnline: true,
    })
    await site.client`update cloud_access_nodes set expires_at=now() where daemon='beta'`
    expect(await (await read(owner.cookie)).json()).toMatchObject({ computerWorkerOnline: false })
    await site.app.request(origin + '/api/auth/sign-out', {
      method: 'POST',
      headers: { origin, cookie: owner.cookie, 'content-type': 'application/json' },
      body: '{}',
    })
    expect((await read(owner.cookie)).status).toBe(401)
  } finally {
    await site.close()
  }
}, 30000)
