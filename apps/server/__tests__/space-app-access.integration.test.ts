import { randomUUID } from 'node:crypto'
import { inArray, eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '../src/db'
import { users, spaceAppInstallations } from '../src/db/schema'
import { createApp } from '../src/bootstrap/application'
import { businessFixture } from './fixtures/business'

describe.runIf(!!process.env.DATABASE_URL)('Space App delegated access over HTTP', () => {
  const { account, container, call } = businessFixture()
  const api = createApp(container)
  const replica = createApp(businessFixture().container)
  const identities: string[] = []
  const input = { email: randomUUID() + '@example.test', password: randomUUID() }
  const credentials = container.resolve('accountCredentials')
  const device = async () =>
    credentials.createSessionTokens(await credentials.verifyPassword(input))
  const send = (auth: string, path: string, body?: object, target = api) =>
    target.request('/api' + path, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + auth, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    })
  async function json(req: Promise<Response> | Response, status = 200) {
    const res = await req,
      body = await res.json()
    expect(res.status, body.code ?? body.error).toBe(status)
    return body
  }
  const base = 'https://space.example.test'
  const name = 'ticket.create',
    permission = 'ticket:write',
    key = 'desk'
  let owner: Awaited<ReturnType<typeof account>>,
    space: string,
    id: string,
    code: string,
    root: string,
    appId: string,
    token: string
  const launch = (auth = token) =>
    json(send(auth, root + '/launch', {})).then((r) => r.launchToken as string)
  const leave = () => send(token, space + '/leave', {})
  const join = () => send(token, space + '/join', { inviteCode: code })
  const active = (proof: string) =>
    json(send(proof, root + '/launch/introspect', {}, replica)).then((r) => r.active)
  const command = (auth = token, channelId?: string) =>
    send(auth, root + '/commands/' + name, { input: { title: 'Ticket' }, channelId })
  const approve = (remember = false) =>
    json(send(token, root + '/approvals', { commandName: name, remember }), 201)
  const inspect = (proof: string) =>
    json(send(proof, '/space-apps/commands/introspect', {}, replica)).then((r) => r.active)
  const upstream = () => {
    let grant = ''
    const handler = vi
      .spyOn(container.resolve('safeHttpClient'), 'fetch')
      .mockImplementation(async (url, request) => {
        expect(url).toBe(base + '/.shadow/commands/' + name)
        grant = new Headers(request?.headers).get('authorization')!.slice(7)
        return Response.json({ ok: true })
      })
    return { handler, grant: () => grant }
  }
  beforeAll(async () => {
    vi.stubEnv('SHADOWOB_SPACE_APP_AUTHORIZATION_WAIT_MS', '0')
    vi.stubEnv('SHADOWOB_DISABLE_RATE_LIMITS', '1')
    owner = await account()
    const person = await credentials.registerUser(input)
    identities.push(owner.id, person.id)
    token = (await device()).accessToken
    const team = await json(
      owner.request('/servers', 'POST', { name: 'Applications ' + randomUUID() }),
      201,
    )
    id = team.id
    code = team.inviteCode
    space = '/servers/' + id
    root = space + '/space-apps/' + key
    await json(join())
    const app = await container.resolve('spaceAppDao').upsert({
      serverId: id,
      appKey: key,
      name: 'Test Desk',
      allowedOrigins: [base],
      apiBaseUrl: base,
      installedByUserId: owner.id,
      manifest: {
        schemaVersion: 'shadow.space-app/1',
        appKey: key,
        name: 'Test Desk',
        api: { baseUrl: base, auth: { type: 'oauth2-bearer' } },
        iframe: { entry: base + '/desk', allowedOrigins: [base] },
        commands: [
          {
            name,
            permission,
            ingress: { path: '/.shadow/commands/' + name, auth: 'shadow-command-jwt' },
            action: 'write',
            dataClass: 'server-private',
          },
        ],
      },
    })
    appId = app.id
  })
  afterEach(() => vi.restoreAllMocks())
  afterAll(async () => {
    vi.unstubAllEnvs()
    if (identities.length) await db.delete(users).where(inArray(users.id, identities))
  })
  it('checks the original device on both replicas and terminates an attached stream on revocation', async () => {
    const current = await device()
    const proof = await launch(current.accessToken)
    expect(await active(proof)).toBe(true)
    const app = await send(proof, root + '/events')
    expect(app.status).toBe(200)
    const stream = app.body!.getReader()
    try {
      expect(new TextDecoder().decode((await stream.read()).value)).toContain('event: ready')
      const fresh = await launch()
      const signedIn = await call('', '/api/auth/sign-in/email', 'POST', input)
      const cookie = signedIn.headers.get('set-cookie')!.split(';')[0]!
      expect((await call(cookie, '/api/v1/sessions/' + current.sessionId, 'DELETE')).status).toBe(
        204,
      )
      expect(await active(proof)).toBe(false)
      expect(await active(fresh)).toBe(true)
      container.resolve('spaceAppEventBus').publish({
        type: 'space_app.command.completed',
        serverId: id,
        spaceAppId: appId,
        appKey: key,
        actorKind: 'user',
        command: name,
        timestamp: new Date().toISOString(),
      })
      expect((await stream.read()).done).toBe(true)
    } finally {
      await stream.cancel()
    }
  })
  it('consumes a one-use confirmation before dispatch, even under competing requests and failed callbacks', async () => {
    const { handler, grant } = upstream()
    expect((await command()).status).toBe(428)
    await approve()
    const attempts = await Promise.all([command(), command(), command()])
    expect(attempts.map((r) => r.status).sort()[0]).toBe(200)
    expect(attempts.filter((r) => r.ok)).toHaveLength(1)
    expect(attempts.filter((r) => !r.ok).every((r) => [403, 428].includes(r.status))).toBe(true)
    expect(handler).toHaveBeenCalledTimes(1)
    expect(await inspect(grant())).toBe(true)
    await approve()
    handler.mockRejectedValueOnce(new Error('Ambiguous upstream timeout'))
    expect((await command()).ok).toBe(false)
    expect((await command()).status).toBe(428)
    expect(handler).toHaveBeenCalledTimes(2)
  })
  it('invalidates delegated launches when PATs and Bot credentials rotate', async () => {
    const personal = await json(send(token, '/tokens', { name: 'App test', scope: '*' }), 201)
    const proof = await launch(personal.token)
    expect(await active(proof)).toBe(true)
    expect(
      (
        await api.request('/api/tokens/' + personal.id, {
          method: 'DELETE',
          headers: { authorization: 'Bearer ' + token },
        })
      ).ok,
    ).toBe(true)
    expect(await active(proof)).toBe(false)
    const bot = await json(
      send(token, '/bots', {
        name: 'DeskBot',
        username: 'desk_' + randomUUID().slice(0, 9),
        allowedServerIds: [id],
      }),
      201,
    )
    identities.push(bot.userId)
    const person = await json(send(token, '/auth/me'))
    const role = async (role: string) =>
      json(owner.request(space + '/members/' + person.id, 'PATCH', { role }))
    await role('admin')
    try {
      expect((await json(send(token, space + '/bots', { botIds: [bot.id] }))).added).toEqual([
        bot.id,
      ])
    } finally {
      await role('member')
    }
    const rotate = async () =>
      (await json(send(token, '/bots/' + bot.id + '/token', {}))).token as string
    const first = await launch(await rotate())
    expect(await active(first)).toBe(true)
    const second = await launch(await rotate())
    expect(await active(first)).toBe(false)
    expect(await active(second)).toBe(true)
  })
  it('discards a late reply if the original device signs out during the call', async () => {
    const current = await device()
    const { handler } = upstream()
    const published = vi.spyOn(container.resolve('spaceAppEventBus'), 'publish')
    const browser = await call('', '/api/auth/sign-in/email', 'POST', input)
    const cookie = browser.headers.get('set-cookie')!.split(';')[0]!
    await approve()
    handler.mockImplementationOnce(async () => {
      expect((await call(cookie, '/api/v1/sessions/' + current.sessionId, 'DELETE')).status).toBe(
        204,
      )
      return Response.json({ ok: true, result: 'late' })
    })
    const result = await command(current.accessToken)
    expect(result.status).toBe(401)
    expect(await result.text()).not.toContain('late')
    expect(handler).toHaveBeenCalledTimes(1)
    expect(published).not.toHaveBeenCalled()
  })
  it('filters private command notifications without disclosing the channel id or closing unrelated subscriptions', async () => {
    const channel = await json(
      owner.request(space + '/channels', 'POST', { name: 'closed', isPrivate: true }),
      201,
    )
    const reader = (await send(await launch(), root + '/events')).body!.getReader()
    const next = async () => new TextDecoder().decode((await reader.read()).value)
    const publish = (command: string, channelId?: string) =>
      container.resolve('spaceAppEventBus').publish({
        type: 'space_app.command.completed',
        serverId: id,
        spaceAppId: appId,
        appKey: key,
        actorKind: 'user',
        command,
        channelId,
        timestamp: new Date().toISOString(),
      })
    try {
      expect(await next()).toContain('space_app.events.ready')
      publish('hidden-command', channel.id)
      publish('visible-command')
      expect(await next()).toContain('visible-command')
      const person = await json(send(token, '/auth/me'))
      await json(
        owner.request('/channels/' + channel.id + '/members', 'POST', { userId: person.id }),
      )
      publish('member-only-command', channel.id)
      const allowed = await next()
      expect(allowed).toContain('member-only-command')
      expect(allowed).not.toContain(channel.id)
      await json(owner.request('/channels/' + channel.id + '/members/' + person.id, 'DELETE'))
      publish('new-hidden-command', channel.id)
      publish('still-subscribed')
      expect(await next()).toContain('still-subscribed')
    } finally {
      await reader.cancel()
    }
  })
  it('checks private channel access and closes the old launch, consent and command after leaving', async () => {
    const { handler, grant } = upstream()
    const old = await launch()
    await approve(true)
    const channel = await json(
      owner.request(space + '/channels', 'POST', { name: 'private', isPrivate: true }),
      201,
    )
    expect((await command(token, channel.id)).ok).toBe(false)
    expect(handler).not.toHaveBeenCalled()
    await json(command())
    expect(await inspect(grant())).toBe(true)
    await json(leave())
    expect(await active(old)).toBe(false)
    expect(await inspect(grant())).toBe(false)
    await json(join())
    expect(await active(old)).toBe(false)
    expect(await inspect(grant())).toBe(false)
    expect((await command()).status).toBe(428)
    expect(await active(await launch())).toBe(true)
  })
  it('requires fresh credentials and approval when the installation is changed', async () => {
    const { grant } = upstream()
    const current = await launch()
    await approve(true)
    await json(command())
    await db
      .update(spaceAppInstallations)
      .set({ updatedAt: new Date(), defaultApprovalMode: 'every_time' })
      .where(eq(spaceAppInstallations.id, appId))
    expect(await active(current)).toBe(false)
    expect(await inspect(grant())).toBe(false)
    expect((await command()).status).toBe(428)
  })
})
