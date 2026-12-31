import { expect, it } from 'vitest'
import { ShadowClient } from '../src/client'
import {
  type ShadowNativeHostedBotInput,
  type ShadowNativeHostingTarget,
  ShadowPlatformClient,
  type ShadowStudioComputerAccess,
  type ShadowStudioComputerBot,
} from '../src/platform-browser'

const origin = 'https://hub.example.test'
const path = '/api/v1/studio/projects/P_01/native/hosting-targets'
const target = {
  computerId: 'd2ddae09-a749-41e9-be8c-699772473b04',
  label: 'Workspace',
  authorization: { kind: 'apiKey', label: 'Personal', vendor: 'deepseek', billing: 'account' },
  revision: 5,
  activeBots: 2,
  computerAccess: true,
  provider: 'opencode',
  profile: 'a'.repeat(64),
  version: '2.6.7',
  model: 'test-model',
} satisfies ShadowNativeHostingTarget
const input = {
  intent: '450e8400-e29b-41d4-a716-446655440004',
  bot: { name: '整理', body: 'cloud' },
  computerId: target.computerId,
  revision: target.revision,
  profile: target.profile,
} satisfies ShadowNativeHostedBotInput

it('shares computer Bot controls with the first-party signed-in browser', () => {
  for (const method of [
    'enableProjectAgent',
    'sendProjectTurn',
    'listProjectTurns',
    'cancelProjectTurn',
    'controlComputerAgent',
  ] as const) {
    expect(typeof ShadowClient.prototype[method]).toBe('function')
    expect(typeof ShadowPlatformClient.prototype[method]).toBe('function')
  }
})

it('only reconnects an existing Bot with a reviewed profile and a fixed intent', async () => {
  const botId = 'agent-' + 'b'.repeat(32)
  const grant = {
    botId,
    computerId: input.computerId,
    generation: 4,
    intent: input.intent,
    profile: target.profile,
  }
  let calls = 0
  const client = new ShadowPlatformClient(origin, async (url, init) => {
    calls++
    expect(String(url)).toBe(origin + path)
    expect(init?.credentials).toBe('same-origin')
    expect(init?.method).toBe('PUT')
    expect(new Headers(init?.headers).has('authorization')).toBe(false)
    expect(JSON.parse(String(init?.body))).toEqual(grant)
    return Response.json({ botId })
  })
  expect(await client.reauthorizeNativeBot('P_01', grant)).toEqual({ botId })
  for (const patch of [
    { generation: 0 },
    { profile: 'old' },
    { botId: '../bad' },
    { intent: '1' },
    { apiKey: 'x' },
    { action: 'start' },
  ]) {
    expect(() => client.reauthorizeNativeBot('P_01', { ...grant, ...patch })).toThrow()
  }
  expect(calls).toBe(1)
})

it('uses the same-origin session for private turns', async () => {
  const payload = { clientId: input.intent, revision: 5, text: 'Check files' }
  const client = new ShadowPlatformClient(origin, async (url, init) => {
    expect(String(url)).toBe(origin + '/api/cloud/computers/' + target.computerId + '/turns')
    expect(init?.credentials).toBe('same-origin')
    expect(init?.redirect).toBe('error')
    expect(init?.method).toBe('POST')
    expect(new Headers(init?.headers).has('authorization')).toBe(false)
    expect(JSON.parse(String(init?.body))).toEqual(payload)
    return Response.json({ replayed: false })
  })
  await client.sendProjectTurn(target.computerId, payload)
})

it('binds a Studio Bot to the selected target using the first-party session', async () => {
  const calls: unknown[] = []
  const { signal } = new AbortController()
  const client = new ShadowPlatformClient(origin, async (url, init) => {
    expect(init?.credentials).toBe('same-origin')
    expect(init?.redirect).toBe('error')
    expect(init?.cache).toBe('no-store')
    expect(init?.signal).toBe(signal)
    const headers = new Headers(init?.headers)
    expect(headers.get('origin')).toBe(origin)
    expect(headers.has('authorization')).toBe(false)
    if (init?.body) expect(headers.get('content-type')).toBe('application/json')
    calls.push([init?.method, String(url), init?.body ? JSON.parse(String(init.body)) : null])
    return Response.json(
      init?.method === 'GET'
        ? { targets: [target] }
        : { botId: 'agent-cbe655d865824333820c26326823c056' },
    )
  })
  expect(await client.listNativeHostingTargets('P_01', signal)).toEqual({ targets: [target] })
  const selected = {
    ...input,
    model: target.model,
    activeBots: target.activeBots,
    bot: { ...input.bot, token: 'private' },
  }
  expect(await client.createNativeHostedBot('P_01', selected, signal)).toEqual({
    botId: 'agent-cbe655d865824333820c26326823c056',
  })
  await client.createNativeHostedBot('P_01', selected, signal)
  expect(calls).toEqual([
    ['GET', origin + path, null],
    ['POST', origin + path, input],
    ['POST', origin + path, input],
  ])
})

it('retains or forgets only the selected generation using the owner session', async () => {
  const path = origin + '/api/cloud/computers/' + target.computerId + '/private-home'
  const calls: unknown[] = []
  const client = new ShadowPlatformClient(origin, async (url, init) => {
    expect(String(url)).toBe(path)
    expect(init?.credentials).toBe('same-origin')
    expect(init?.redirect).toBe('error')
    expect(init?.cache).toBe('no-store')
    calls.push([init?.method, init?.body ? JSON.parse(String(init.body)) : null])
    return Response.json({ generation: 5, enabled: false })
  })
  await client.getPrivateHome(target.computerId)
  const change = { generation: 5, action: 'forget' } as const
  await client.changePrivateHome(target.computerId, change)
  expect(() => client.getPrivateHome('../bad')).toThrow()
  expect(() => client.changePrivateHome(target.computerId, { ...change, generation: 0 })).toThrow()
  expect(() =>
    client.changePrivateHome(target.computerId, { ...change, secret: true } as typeof change),
  ).toThrow()
  expect(calls).toEqual([
    ['GET', null],
    ['PUT', change],
  ])
})

const modes: ShadowStudioComputerAccess[] = ['isolated', 'workspace', 'desktop']
it.each(
  modes,
)('passes an explicitly selected %s grant unchanged on retry', async (computerAccess) => {
  const calls: unknown[] = []
  const client = new ShadowPlatformClient(origin, async (url, init) => {
    expect(String(url)).toBe(origin + path)
    expect(init?.method).toBe('POST')
    calls.push(JSON.parse(String(init?.body)))
    return Response.json({ botId: 'agent-cbe655d865824333820c26326823c056' })
  })
  const request = { ...input, computerAccess }
  await client.createNativeHostedBot('P_01', request)
  await client.createNativeHostedBot('P_01', request)
  expect(calls).toEqual([request, request])
})

it('keeps independent Studio Bot grants and readiness alongside legacy hosting across computer pages', async () => {
  const studioBots = [
    {
      projectId: 'P_01',
      botId: 'agent-cbe655d865824333820c26326823c056',
      computerAccess: 'workspace',
      ready: true,
    },
    {
      projectId: 'P_02',
      botId: 'agent-427cded4dc1241a2b36d2add9ee7f9d3',
      computerAccess: 'desktop',
      ready: false,
    },
  ] satisfies ShadowStudioComputerBot[]
  const first = { id: 'first', hosting: { id: 'legacy' }, studioBots: [] }
  const second = { id: target.computerId, hosting: null, studioBots }
  const client = new ShadowPlatformClient(origin, async (url) => {
    const { pathname, searchParams } = new URL(String(url))
    expect(pathname).toBe('/api/cloud/computers')
    return Response.json(
      searchParams.get('cursor') === 'page-2'
        ? { computers: [second], next: null }
        : { computers: [first], next: 'page-2' },
    )
  })
  const page = await client.getComputerControlPage({ cursor: 'page-2' })
  expect(page.computers[0]?.studioBots).toEqual(studioBots)
  expect(await client.getComputerControl()).toEqual({ computers: [first, second] })
})

it('rejects invalid project segments or creation data before transport and accepts no targets', async () => {
  let calls = 0
  const client = new ShadowPlatformClient(origin, async () => {
    calls++
    return Response.json({ targets: [] })
  })
  expect(() => client.listNativeHostingTargets('a/b')).toThrow('Invalid route segment')
  expect(() => client.createNativeHostedBot('%2E%2E', input)).toThrow('Invalid route segment')
  for (const patch of [
    { intent: 'x' },
    { computerId: 'x' },
    { revision: 0 },
    { revision: 1.5 },
    { revision: 2 ** 31 },
    { computerAccess: target.computerAccess },
    { computerAccess: false },
    { computerAccess: null },
    { computerAccess: 'all' },
    { bot: { name: ' ', body: 'cloud' } },
    { bot: { name: 'x' } },
  ]) {
    expect(() =>
      client.createNativeHostedBot('P_01', { ...input, ...patch } as ShadowNativeHostedBotInput),
    ).toThrow(TypeError)
  }
  expect(calls).toBe(0)
  expect(await client.listNativeHostingTargets('P_01')).toEqual({ targets: [] })
  expect(calls).toBe(1)
})

it.each([
  400, 401, 403, 404, 409,
])('preserves the server failure %i for native hosting', async (status) => {
  const client = new ShadowPlatformClient(origin, async () =>
    Response.json({ code: 'unavailable' }, { status }),
  )
  await expect(client.createNativeHostedBot('P_01', input)).rejects.toMatchObject({
    status,
    code: 'unavailable',
  })
})

it('keeps the Studio identity and generation fence on state and release operations', async () => {
  const calls: unknown[] = []
  const client = new ShadowPlatformClient(origin, async (url, init) => {
    expect(init?.redirect).toBe('error')
    expect(init?.cache).toBe('no-store')
    expect(init?.credentials).toBe('same-origin')
    expect(new Headers(init?.headers).has('authorization')).toBe(false)
    calls.push([init?.method, String(url), init?.body ? JSON.parse(String(init.body)) : null])
    return Response.json({})
  })
  const bot = 'agent-' + 'a'.repeat(32)
  const placement = ['P_01', target.computerId, bot] as const
  const link = origin + '/api/cloud/computers/' + target.computerId + '/studio-bots/P_01/' + bot
  const payload = { intent: input.intent, generation: 3 }
  await client.getNativeHostedBot(...placement)
  const actions = [
    { ...payload, action: 'drain' },
    { ...payload, action: 'publish', releaseId: 'opencode-2' },
    { ...payload, action: 'rollback', revision: 1 },
    { ...payload, action: 'start' },
  ] as const
  for (const a of actions) await client.changeNativeHostedBot(...placement, a)
  for (const id of ['..', 'P?query', 'p/x'])
    expect(() => client.getNativeHostedBot(id, target.computerId, bot)).toThrow()
  expect(() => client.getNativeHostedBot('P_01', '../', bot)).toThrow()
  expect(() => client.getNativeHostedBot('P_01', target.computerId, 'invalid')).toThrow()
  for (const a of [
    { ...actions[0], generation: 0 },
    { ...actions[1], releaseId: 'image/path' },
    { ...actions[0], command: 'unexpected' },
    { ...actions[2], revision: 0 },
    { ...actions[3], intent: 'invalid' },
  ])
    expect(() => client.changeNativeHostedBot(...placement, a)).toThrow()
  expect(calls).toEqual([['GET', link, null], ...actions.map((a) => ['POST', link, a])])
})

it('never adds drive deletion to an unconfirmed computer action', async () => {
  const payloads: unknown[] = []
  const client = new ShadowPlatformClient(origin, async (url, init) => {
    expect(new URL(String(url)).pathname).toBe('/api/cloud/computers/pc/actions')
    payloads.push(JSON.parse(String(init?.body)))
    return Response.json({ id: 'pc', generation: 4, action: 'destroy' })
  })
  const command = { generation: 3, action: 'destroy' } as const
  await client.controlManagedComputer('pc', command)
  await client.controlManagedComputer('pc', { ...command, deleteDrive: true })
  expect(payloads).toEqual([command, { ...command, deleteDrive: true }])
})
