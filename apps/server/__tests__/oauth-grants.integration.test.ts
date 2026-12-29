import { readFile } from 'node:fs/promises'
import postgres from 'postgres'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { and, eq, inArray } from 'drizzle-orm'
import { beforeAll, afterAll, it, describe, expect, vi } from 'vitest'
import { createApp } from '../src/bootstrap/application'
import { db } from '../src/db'
import {
  users,
  oauthAuthorizationCodes as codes,
  oauthAccessTokens as tokens,
  oauthConsents,
} from '../src/db/schema'
import { OAuthAppDao } from '../src/modules/integrations/data/oauth.dao'
import { businessFixture } from './fixtures/business'

describe.runIf(process.env.DATABASE_URL)(
  'Device consent and delegated credentials on both deployments',
  () => {
    const { app, account, container } = businessFixture()
    const full = createApp(businessFixture().container)
    type Client = Awaited<ReturnType<typeof account>>
    let dev: Client
    let human: Client
    const uri = 'https://client.example.test/login'
    beforeAll(async () => {
      ;[dev, human] = await Promise.all([account(), account()])
      await db.update(users).set({ isAdmin: true }).where(eq(users.id, dev.id))
    })
    afterAll(async () => {
      if (dev && human) await db.delete(users).where(inArray(users.id, [dev.id, human.id]))
    })
    const post = (server: typeof app, input: object) =>
      server.request('/api/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      })
    const resource = (server: typeof app, token: string, path = 'userinfo') =>
      server.request('/api/oauth/' + path, { headers: { authorization: 'Bearer ' + token } })
    async function json(req: Promise<Response>, status = 200) {
      const response = await req
      expect(response.status).toBe(status)
      return response.json()
    }
    async function registration(publicClient = false) {
      const created = await json(
        dev.request('/oauth/apps', 'POST', {
          name: 'Integration client',
          redirectUris: [uri],
          publicClient,
        }),
        201,
      )
      const verifier = randomBytes(48).toString('base64url')
      const codeChallenge = createHash('sha256').update(verifier).digest('base64url')
      const client = { client_id: created.clientId, client_secret: created.clientSecret }
      const request = {
        clientId: created.clientId,
        redirectUri: uri,
        codeChallenge,
        codeChallengeMethod: 'S256',
        state: randomUUID(),
      }
      const approve = async (scope: string, silent = false, actor = human) => {
        const response = await json(
          actor.request('/oauth/authorize' + (silent ? '/silent' : ''), 'POST', {
            ...request,
            scope,
          }),
        )
        const redirect = new URL(response.redirectUrl)
        expect(redirect.searchParams.get('state')).toBe(request.state)
        return {
          grant_type: 'authorization_code',
          ...client,
          code_verifier: verifier,
          redirect_uri: uri,
          code: redirect.searchParams.get('code')!,
        }
      }
      const refresh = (result: { refresh_token: string }) => ({
        grant_type: 'refresh_token',
        refresh_token: result.refresh_token,
        ...client,
      })
      return { created, approve, refresh, request, codeChallenge }
    }

    it('uses the same Bot for delegated creation, first-party installation, delivery and removal', async () => {
      const { approve } = await registration()
      const scopes = 'user:read bots:create bots:manage servers:write'
      const owner = await json(post(app, await approve(scopes)))
      const visitor = await json(post(full, await approve(scopes, false, dev)))
      const delegated = (path: string, body: object, token = owner.access_token) =>
        app.request('/api/oauth/' + path, {
          method: 'POST',
          body: JSON.stringify(body),
          headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        })
      const bot = await json(delegated('bots', { name: 'Delegated Bot' }), 201)
      const path = '/bots/' + bot.id
      const credential = path + '/token'
      expect(await json(human.request(credential))).toEqual({
        active: false,
        issuedAt: null,
        expiresAt: null,
      })
      expect((await dev.request(credential)).status).toBe(404)
      expect((await dev.request(credential, 'DELETE')).status).toBe(404)
      const issued = await json(human.request(credential, 'POST', {}))
      const probe = () =>
        full.request('/api' + path + '/config', {
          headers: { authorization: 'Bearer ' + issued.token },
        })
      expect((await probe()).status).toBe(200)
      expect(await json(human.request(credential))).toEqual({
        active: true,
        issuedAt: expect.any(String),
        expiresAt: issued.expiresAt,
      })
      expect(
        (
          await full.request('/api' + credential, {
            method: 'POST',
            headers: { authorization: 'Bearer ' + issued.token },
          })
        ).status,
      ).toBe(403)
      expect((await dev.request(credential, 'DELETE')).status).toBe(404)
      expect((await probe()).status).toBe(200)
      for (let i = 0; i < 2; i++)
        expect(await json(human.request(credential, 'DELETE'))).toEqual({ ok: true })
      expect((await probe()).status).toBe(401)
      expect(await json(human.request(credential))).toEqual({
        active: false,
        issuedAt: null,
        expiresAt: null,
      })
      const space = await json(
        human.request('/servers', 'POST', { name: 'Bot ' + randomUUID() }),
        201,
      )
      const team = '/servers/' + space.id
      const [general] = await json(human.request(team + '/channels'))
      const channel = '/channels/' + general.id
      const install = () => human.request(team + '/bots', 'POST', { botIds: [bot.id] })
      const send = (token?: string) =>
        delegated(
          'bots/' + bot.id + '/messages',
          { channelId: general.id, content: 'By Bot' },
          token,
        )
      expect(await json(human.request(path))).toMatchObject({
        id: bot.id,
        ownerId: human.id,
        botUser: { id: bot.userId, isBot: true },
      })
      expect((await dev.request(path, 'PATCH', { botMode: 'shareable' })).status).toBe(403)
      expect(
        (await human.request(path, 'PATCH', { config: { lastToken: 'blocked' } })).status,
      ).toBe(400)
      expect(
        (await delegated('servers/' + space.id + '/invite', { userId: bot.userId })).status,
      ).toBe(403)
      expect((await json(install())).failed).toHaveLength(1)
      await json(human.request(path, 'PATCH', { allowedServerIds: [space.id] }))
      const memberDao = container.resolve('channelMemberDao')
      const fail = vi.spyOn(memberDao, 'add').mockRejectedValueOnce(new Error('channel add failed'))
      try {
        await expect(memberDao.addServerMember(general.id, bot.userId, human.id)).rejects.toThrow(
          'channel add failed',
        )
      } finally {
        fail.mockRestore()
      }
      expect(await container.resolve('serverDao').getMember(space.id, bot.userId)).toBeNull()
      const missing = randomUUID()
      const { added, failed } = await json(
        human.request(team + '/bots', 'POST', { botIds: [bot.id, missing, bot.id] }),
      )
      expect(added).toEqual([bot.id])
      expect(failed).toEqual([{ botId: missing, error: 'Bot not found' }])
      expect((await json(install())).failed).toEqual([
        { botId: bot.id, error: 'Bot is already a server member' },
      ])
      expect((await send()).status).toBe(403)
      await json(human.request(channel + '/members', 'POST', { userId: bot.userId }))
      expect((await send(visitor.access_token)).status).toBe(404)
      expect((await json(send(), 201)).authorId).toBe(bot.userId)
      expect(
        (await json(human.request(channel + '/members'))).map((m: { userId: string }) => m.userId),
      ).toContain(bot.userId)
      await json(human.request(path, 'PATCH', { allowedServerIds: [] }))
      expect((await send()).status).toBe(403)
      expect(
        (await json(human.request(channel + '/members'))).map((m: { userId: string }) => m.userId),
      ).not.toContain(bot.userId)
      expect(
        (await json(human.request(team + '/members'))).map((m: { userId: string }) => m.userId),
      ).not.toContain(bot.userId)
      const own = await json(
        human.request('/bots', 'POST', {
          name: 'First party',
          username: 'b_' + randomUUID().slice(0, 12),
        }),
        201,
      )
      expect((await json(human.request('/bots'))).map((b: { id: string }) => b.id)).toEqual(
        expect.arrayContaining([own.id, bot.id]),
      )
      await json(human.request('/bots/' + own.id, 'PATCH', { allowedServerIds: [space.id] }))
      const [first, second] = await Promise.all(
        [0, 1].map(() => json(human.request(team + '/bots', 'POST', { botIds: [own.id] }))),
      )
      expect([...first.added, ...second.added]).toEqual([own.id])
      expect([...first.failed, ...second.failed]).toEqual([
        { botId: own.id, error: 'Bot is already a server member' },
      ])
      await json(human.request('/bots/' + own.id, 'DELETE'))
      expect((await human.request('/bots/' + own.id)).status).toBe(404)
      await json(human.request(path, 'DELETE'))
      expect((await send()).status).toBe(404)
    })

    it('invalidates delegated tokens, pending codes and consents on suspension, including after reinstatement', async () => {
      const member = await account()
      try {
        const { approve, refresh } = await registration()
        const code = await approve('user:read', false, member)
        const access = await json(post(app, code))
        const pending = await approve('user:read', true, member)
        expect((await resource(full, access.access_token)).status).toBe(200)
        const path = '/admin/accounts/' + member.id + '/access'
        const change = async (status: string) => {
          const current = await json(dev.request(path))
          return json(
            dev.request(path, 'POST', {
              expectedVersion: current.version,
              expectedStatus: current.status,
              status,
              reason: 'Independent moderation review',
              idempotencyKey: randomUUID(),
            }),
          )
        }
        expect((await change('suspended')).status).toBe('suspended')
        expect((await resource(app, access.access_token)).status).toBe(401)
        expect((await change('active')).status).toBe('active')
        expect((await resource(full, access.access_token)).status).toBe(401)
        expect((await post(full, pending)).status).toBe(400)
        expect((await post(app, refresh(access))).status).toBe(401)
        expect(
          await db.select().from(oauthConsents).where(eq(oauthConsents.userId, member.id)),
        ).toHaveLength(0)
      } finally {
        await db.delete(users).where(eq(users.id, member.id))
      }
    })
    it('publishes management through device sessions and isolates token endpoints from cookies', async () => {
      const { created, request, codeChallenge, approve } = await registration(true)
      expect(created.clientSecret).toBeUndefined()
      const path = '/oauth/apps/' + created.id
      const apps = await json(dev.request('/oauth/apps'))
      expect(apps.find((x: { id: string }) => x.id === created.id)).not.toHaveProperty(
        'clientSecretHash',
      )
      expect((await human.request(path, 'DELETE')).status).toBe(404)
      expect((await json(dev.request(path, 'PATCH', { name: 'Updated' }))).name).toBe('Updated')
      const query = new URLSearchParams({
        response_type: 'code',
        client_id: created.clientId,
        redirect_uri: uri,
        scope: 'user:read',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
      })
      expect(await json(human.request('/oauth/authorize?' + query))).toMatchObject({
        appName: 'Updated',
        publicClient: true,
      })
      expect(
        (await human.request('/oauth/authorize/silent', 'POST', { ...request, scope: 'user:read' }))
          .status,
      ).toBe(428)
      expect((await human.request('/api/oauth/userinfo')).status).toBe(401)
      const exchange = await approve('user:read')
      expect(
        (await post(app, { ...exchange, code_verifier: randomBytes(48).toString('base64url') }))
          .status,
      ).toBe(400)
      const result = await json(post(app, exchange))
      expect((await resource(full, result.access_token)).status).toBe(200)
      expect((await dev.request(path + '/reset-secret', 'POST')).status).toBe(400)
      await json(dev.request(path, 'DELETE'))
      expect((await resource(app, result.access_token)).status).toBe(401)
    })
    it('atomically consumes one code and one refresh token across two servers, retaining the original scope', async () => {
      const { created, approve, refresh } = await registration()
      const code = await approve('user:read')
      const [saved] = await db.select().from(codes).where(eq(codes.appId, created.id))
      expect(saved!.code).not.toContain(code.code)
      expect((await post(app, { ...code, code_verifier: undefined })).status).toBe(400)
      const failures = vi
        .spyOn(OAuthAppDao.prototype, 'createRefreshToken')
        .mockRejectedValueOnce(Error('simulated persistence failure'))
      try {
        expect((await post(app, code)).status).toBe(500)
      } finally {
        failures.mockRestore()
      }
      expect(await db.select().from(tokens).where(eq(tokens.appId, created.id))).toHaveLength(0)
      const access = await Promise.all([post(full, code), post(app, code)])
      expect(access.map((x) => x.status).sort()).toEqual([200, 400])
      const token = await access.find((x) => x.ok)!.json()
      const [wide] = await Promise.all([
        approve('user:read user:email'),
        approve('user:read user:email'),
      ])
      expect(
        await db
          .select()
          .from(oauthConsents)
          .where(and(eq(oauthConsents.appId, created.id), eq(oauthConsents.userId, human.id))),
      ).toHaveLength(1)
      const rotations = await Promise.all([post(app, refresh(token)), post(full, refresh(token))])
      expect(rotations.map((x) => x.status).sort()).toEqual([200, 401])
      const rotated = await rotations.find((x) => x.ok)!.json()
      expect(rotated.scope).toBe('user:read')
      expect(await json(resource(app, rotated.access_token))).not.toHaveProperty('email')
      const withEmail = await json(post(full, wide))
      expect(await json(resource(app, withEmail.access_token))).toHaveProperty('email')
      const pending = await approve('user:read', true)
      expect(await json(human.request('/oauth/consents'))).toContainEqual(
        expect.objectContaining({ appId: created.id, scope: 'user:read user:email' }),
      )
      await json(human.request('/oauth/revoke', 'POST', { appId: created.id }))
      expect((await post(full, pending)).status).toBe(400)
      expect((await post(app, refresh(rotated))).status).toBe(401)
      expect((await resource(full, withEmail.access_token)).status).toBe(401)
      expect((await resource(app, rotated.access_token)).status).toBe(401)
    })
    it('redeems all paid units across deployments, including older unused entitlements', async () => {
      const { created, approve } = await registration()
      const { access_token: token } = await json(
        post(app, await approve('commerce:read commerce:write')),
      )
      const info = {
        resourceType: 'external_app',
        resourceId: created.clientId + ':asset',
        capability: 'use',
      }
      const path = 'commerce/entitlements'
      const lookup = () => resource(app, token, path + '?' + new URLSearchParams(info))
      const redeem = (
        server: typeof app = app,
        idempotencyKey = randomUUID(),
        metadata = { externalRef: 'provider' },
      ) =>
        server.request('/api/oauth/' + path + '/redeem', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
          body: JSON.stringify({ ...info, idempotencyKey, metadata }),
        })
      const shop = await json(
        dev.request('/me/shop', 'POST', { name: 'Provider', visibility: 'public' }),
      )
      const root = '/shops/' + shop.id
      const item = await json(
        dev.request(root + '/products', 'POST', {
          type: 'entitlement',
          status: 'active',
          name: 'Credit',
          slug: randomUUID(),
          basePrice: 10,
          entitlementConfig: { ...info, repeatable: true, durationSeconds: 2592000 },
          idempotencyKey: randomUUID(),
        }),
        201,
      )
      await json(
        dev.request('/admin/wallet/adjustments', 'POST', {
          userId: human.id,
          delta: 1000,
          reason: 'Provider integration',
          idempotencyKey: randomUUID(),
        }),
        201,
      )
      const key = randomUUID()
      expect((await redeem(app, key)).status).toBe(404)
      expect((await json(lookup())).allowed).toBe(false)
      const batch = await json(
        human.request(root + '/orders', 'POST', {
          items: [{ productId: item.id, quantity: 3 }],
          expectedAmount: 30,
          idempotencyKey: randomUUID(),
        }),
        201,
      )
      expect((await json(lookup())).allowed).toBe(true)
      const first = await Promise.all([json(redeem(app, key)), json(redeem(full, key))])
      expect(first[0]).toEqual(first[1])
      expect(first[0].entitlement.orderId).toBe(batch.id)
      const cancel = await human.request(
        '/entitlements/' + first[0].entitlement.id + '/cancel',
        'POST',
        {},
      )
      expect(cancel.status).toBe(409)
      expect(await cancel.json()).toMatchObject({ code: 'ORDER_REFUND_REVIEW_REQUIRED' })
      expect((await json(lookup())).allowed).toBe(true)
      expect((await redeem(app, key, { externalRef: 'other' })).status).toBe(409)
      const newer = new Set<string>()
      for (let n = 0; n < 26; n++) {
        const result = await json(
          human.request(root + '/products/' + item.id + '/purchase', 'POST', {
            expectedAmount: 10,
            idempotencyKey: randomUUID(),
          }),
          201,
        )
        newer.add(result.entitlement.id)
      }
      for (let n = 0; n < 26; n++) {
        const receipt = await json(redeem())
        expect(newer.delete(receipt.entitlement.id)).toBe(true)
      }
      expect(newer.size).toBe(0)
      expect((await json(redeem())).entitlement.orderId).toBe(batch.id)
      const last = await Promise.all([redeem(), redeem(full)])
      expect(last.map((r) => r.status).sort()).toEqual([200, 409])
      expect((await last.find((r) => r.status === 200)!.json()).entitlement.orderId).toBe(batch.id)
      expect(await last.find((r) => r.status === 409)!.json()).toMatchObject({
        code: 'EXTERNAL_ENTITLEMENT_ALREADY_REDEEMED',
      })
      expect(await json(redeem(full, key))).toEqual(first[0])
      expect((await redeem()).status).toBe(409)
    })

    it('invalidates earlier approvals on narrowing and binds issued credentials to the current client', async () => {
      const { created, approve, refresh } = await registration()
      const wide = await json(post(app, await approve('user:read user:email')))
      const old = await approve('user:read user:email', true)
      const narrow = await json(post(full, await approve('user:read')))
      expect((await resource(full, wide.access_token)).status).toBe(401)
      expect((await post(app, refresh(wide))).status).toBe(401)
      expect((await post(full, old)).status).toBe(400)
      expect((await resource(app, narrow.access_token)).status).toBe(200)
      const previous = await approve('user:read', true)
      const { clientSecret } = await json(
        dev.request('/oauth/apps/' + created.id + '/reset-secret', 'POST'),
      )
      expect(clientSecret).not.toBe(created.clientSecret)
      expect((await post(app, { ...previous, client_secret: clientSecret })).status).toBe(400)
      expect((await resource(full, narrow.access_token)).status).toBe(401)
      expect((await post(app, { ...refresh(narrow), client_secret: clientSecret })).status).toBe(
        401,
      )
    })
  },
)

it.runIf(process.env.DATABASE_URL)(
  'upgrades racing decisions without combining scopes or retaining removed grants',
  async () => {
    const q = postgres(process.env.DATABASE_URL!, { max: 1 })
    try {
      const upgrade = await readFile(
        new URL('../src/db/migrations/0189_oauth_grant_lifecycle.sql', import.meta.url),
        'utf8',
      )
      await q.begin(async (tx) => {
        await tx.unsafe(`
       CREATE TEMP TABLE oauth_apps (id int, is_active boolean) ON COMMIT DROP;
       CREATE TEMP TABLE oauth_consents (id int,app_id int,user_id int,scope text,created_at int,updated_at int) ON COMMIT DROP;
       CREATE TEMP TABLE oauth_access_tokens (app_id int,user_id int,scope text) ON COMMIT DROP;
       CREATE TEMP TABLE oauth_authorization_codes (app_id int,user_id int,scope text,used boolean,code text,expires_at timestamptz) ON COMMIT DROP;
       INSERT INTO oauth_apps VALUES(1,true);
       INSERT INTO oauth_consents VALUES (1,1,2,'user:read user:email',1,1),(2,1,2,'user:read',1,2);
       INSERT INTO oauth_access_tokens VALUES (1,2,'user:read'),(1,2,'user:email'),(1,4,'user:read');
       INSERT INTO oauth_authorization_codes VALUES (1,2,'user:read',false,'open',now()+interval '1 min'),
        (1,2,'user:email',false,'narrowed',now()+interval '1 min'),(1,2,'user:read',true,'old',now());
     `)
        for (const sql of upgrade.split('--> statement-breakpoint')) await tx.unsafe(sql)
        expect(await tx`select scope from oauth_consents`).toEqual([{ scope: 'user:read' }])
        expect(await tx`select scope from oauth_access_tokens`).toEqual([{ scope: 'user:read' }])
        expect(await tx`select code from oauth_authorization_codes`).toEqual([
          { code: 'sha256:' + createHash('sha256').update('open').digest('hex') },
        ])
      })
    } finally {
      await q.end()
    }
  },
)
