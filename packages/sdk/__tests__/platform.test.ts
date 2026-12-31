import { expect, it, vi } from 'vitest'
import { ShadowPlatformClient } from '../src/platform'

it('supports private workspace files, execution and hosting on the same device session', async () => {
  const bytes = new Uint8Array([0, 255, 129, 13]).buffer
  const calls: { path: string; options: RequestInit }[] = []
  const client = new ShadowPlatformClient(
    'https://api.example.test',
    async (input, options = {}) => {
      const url = new URL(String(input))
      expect(url.origin).toBe('https://api.example.test')
      expect(options).toMatchObject({
        credentials: 'same-origin',
        redirect: 'error',
        cache: 'no-store',
      })
      expect(new Headers(options.headers).has('Authorization')).toBe(false)
      calls.push({ path: url.pathname, options })
      if (url.pathname.endsWith('/file')) {
        expect(url.searchParams.get('path')).toBe('目录/a b.bin')
        if (options.method === 'GET') return new Response(bytes)
      }
      return Response.json({ revision: 2 })
    },
  )
  await client.createSandboxWorkspace('Test')
  await client.uploadSandboxFile('one', 1, '目录/a b.bin', bytes)
  const file = await client.downloadSandboxFile('one', 2, '目录/a b.bin')
  expect(await file.arrayBuffer()).toEqual(bytes)
  await client.restoreSandboxWorkspace('one', 2, 1)
  await client.submitSandboxJob({ task: 'text-stats', input: 'test' }, 'job')
  await client.createHosting('test', 'release', 'host')
  await client.publishComputerApp('pc', 0, 1)
  const change = { action: 'move', entries: [{ path: 'docs', target: '回顾' }] } as const
  await client.changeSandboxPaths('one', 3, { action: change.action, entries: [...change.entries] })
  expect(JSON.parse(String(calls[7]?.options.body))).toEqual({ revision: 3, change })
  expect(calls.map(({ path }) => path)).toEqual([
    '/api/cloud/sandbox-workspaces',
    '/api/cloud/sandbox-workspaces/one/file',
    '/api/cloud/sandbox-workspaces/one/file',
    '/api/cloud/sandbox-workspaces/one/restore',
    '/api/cloud/sandbox-jobs',
    '/api/cloud/hostings',
    '/api/cloud/computers/pc/app',
    '/api/cloud/sandbox-workspaces/one/paths',
  ])
  expect(calls[1]?.options).toMatchObject({
    method: 'PUT',
    body: bytes,
    headers: { 'Content-Type': 'application/octet-stream' },
  })
  expect(calls[3]?.options.body).toBe('{"revision":2,"from":1}')
  expect(calls[4]?.options.headers).toMatchObject({
    'Content-Type': 'application/json',
    'Idempotency-Key': 'job',
  })
  expect(calls[5]?.options.headers).toMatchObject({ 'Idempotency-Key': 'host' })
  await expect(client.getSandboxWorkspace('..')).rejects.toThrow()
  await expect(client.getHosting('a/b')).rejects.toThrow()
  expect(calls).toHaveLength(8)
})

it('uses one origin, no authorization header, typed project payloads and no persistent JS credentials', async () => {
  const send = vi.fn(
    async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{"success":true}'),
  )
  const client = new ShadowPlatformClient('https://studio.test', send)
  await client.signIn({ email: 'test@example.test', password: 'example' })
  await client.associateComputer('p', null)
  await client.sendProjectChannelMessage('p', 'general', { clientId: 'id', content: 'hello' })
  await client.projectChannelMessages('p', 'general', { before: 'a b' })
  await client.signOut()
  const calls = send.mock.calls
  expect(calls.map((call) => call[0])).toEqual(
    [
      '/api/auth/sign-in/email',
      '/api/v1/project-services/p/computer',
      '/api/v1/project-services/p/channels/general/messages',
      '/api/v1/project-services/p/channels/general/messages?before=a+b',
      '/api/auth/sign-out',
    ].map((x) => 'https://studio.test' + x),
  )
  for (const [, init] of calls) {
    expect(init).toMatchObject({
      credentials: 'same-origin',
      redirect: 'error',
      headers: { Origin: 'https://studio.test' },
    })
    expect(new Headers(init?.headers).has('authorization')).toBe(false)
  }
  expect(calls[1]?.[1]?.body).toBe('{"computerId":null}')
  expect(() => client.projectChannelMessages('..', 'general')).toThrow()
  expect(() => client.revokeDevice('x/y')).toThrow()
})
it('passes search, selected project, and cancellation through a single first-party request', async () => {
  const send = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({}))
  const client = new ShadowPlatformClient('https://studio.test', send)
  const { signal } = new AbortController()
  await client.permissions(signal)
  await client.listProjectServices()
  await client.listProjectServices('last', { q: '草稿 50%&', selected: 'a:b', limit: 20, signal })
  await client.projectChannelMessages('a:b', 'general', { signal })
  const calls = send.mock.calls
  expect(calls.map((call) => call[0])).toEqual([
    'https://studio.test/api/v1/me/permissions',
    'https://studio.test/api/v1/project-services',
    'https://studio.test/api/v1/project-services?after=last&q=%E8%8D%89%E7%A8%BF+50%25%26&selected=a%3Ab&limit=20',
    'https://studio.test/api/v1/project-services/a%3Ab/channels/general/messages',
  ])
  for (const index of [0, 2, 3]) expect(calls[index]?.[1]?.signal).toBe(signal)
})
it('rejects cross-site paths and insecure off-device origins', async () => {
  for (const url of [
    'http://studio.test',
    'https://host/path',
    'https://user@host',
    'https://host?token=x',
  ])
    expect(() => new ShadowPlatformClient(url)).toThrow()
  const client = new ShadowPlatformClient(
    'http://127.0.0.1:8080',
    async () => new Response('{"code":"EXPIRED"}', { status: 401 }),
  )
  await expect(client.me()).rejects.toMatchObject({ status: 401, code: 'EXPIRED' })
})

it('keeps browser and desktop authorization on the account endpoints', async () => {
  const calls: [string, RequestInit | undefined][] = []
  const client = new ShadowPlatformClient('https://api.example.test', async (input, init) => {
    calls.push([String(input), init])
    return Response.json({})
  })
  await client.signInMethods()
  await client.beginSignIn({ provider: 'github', desktop: true, link: false })
  await client.desktopSignInCode()
  await client.finishSignIn('00000001')
  expect(calls.map(([url]) => new URL(url).pathname)).toEqual([
    '/api/auth/methods',
    '/api/auth/federation/start',
    '/api/auth/federation/device',
    '/api/auth/federation/finish',
  ])
  expect(JSON.parse(String(calls[1]?.[1]?.body))).toMatchObject({
    provider: 'github',
    desktop: true,
  })
  expect(calls[3]?.[1]?.body).toBe('{"proof":"00000001"}')
  for (const [, init] of calls)
    expect(init).toMatchObject({ credentials: 'same-origin', redirect: 'error', cache: 'no-store' })
})
