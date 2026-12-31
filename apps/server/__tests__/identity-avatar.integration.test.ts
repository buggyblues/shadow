import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { inArray } from 'drizzle-orm'
import { describe, it, expect, vi } from 'vitest'
import { createApp } from '../src/bootstrap/application'
import { db } from '../src/db'
import { users } from '../src/db/schema'
import { MediaService } from '../src/modules/storage/services/media.service'
import { accountFixture } from './fixtures/account-site'
import { messageBucket } from './fixtures/message-bucket'
import { businessFixture } from './fixtures/business'

describe.runIf(process.env.DATABASE_URL && process.env.SHADOW_TEST_OBJECT_STORE === '1')(
  'Identity avatar publication',
  () => {
    async function bucket() {
      const release = await messageBucket()
      vi.stubEnv('MINIO_BUCKET', process.env.SHADOW_WORKSPACE_BUCKET!)
      return async () => {
        vi.unstubAllEnvs()
        await release()
      }
    }
    async function picture() {
      const { default: sharp } = await import('sharp')
      return sharp({ create: { width: 48, height: 48, channels: 3, background: '#478980' } })
        .png()
        .toBuffer()
    }

    it('uses public avatar IDs and authorizes both writers against the same user and asset', async () => {
      const close = await bucket()
      const { app, container, account } = businessFixture()
      const full = createApp(container)
      const owner = await account()
      const peer = await account()
      const authenticated = async (id: string) => {
        const user = await container.resolve('userDao').findById(id)
        const { accessToken } = await container
          .resolve('accountCredentials')
          .createSessionTokens(user!)
        return (path: string, body?: FormData | object) =>
          full.request('/api/' + path, {
            method: !body ? 'GET' : body instanceof FormData ? 'POST' : 'PATCH',
            headers: {
              authorization: 'Bearer ' + accessToken,
              ...(body instanceof FormData ? {} : { 'content-type': 'application/json' }),
            },
            body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
          })
      }
      const patch = (avatarUrl: string | null) =>
        owner.request('/api/v1/me', 'PATCH', { avatarUrl })
      try {
        const write = await authenticated(owner.id)
        const other = await authenticated(peer.id)
        const data = await picture()
        const form = (buffer: Buffer, kind?: string) => {
          const payload = new FormData()
          payload.set(
            'file',
            new File([new Uint8Array(buffer)], 'profile.png', { type: 'image/png' }),
          )
          if (kind) payload.set('kind', kind)
          return payload
        }
        expect(
          (await owner.request('/account/avatar', 'POST', form(Buffer.from('invalid')))).status,
        ).toBe(400)
        const upload = await owner.request('/account/avatar', 'POST', form(data))
        expect(upload.status).toBe(201)
        const { avatarUrl } = await upload.json()
        expect(avatarUrl).toMatch(/^\/api\/avatars\/[0-9a-f-]+$/)
        expect((await patch(avatarUrl)).status).toBe(200)
        expect((await (await write('auth/me')).json()).avatarUrl).toBe(avatarUrl)
        for (const server of [app, full]) {
          const result = await server.request(avatarUrl)
          expect(result.status).toBe(200)
          expect(result.headers.get('content-type')).toMatch(/^image\//)
          expect((await result.arrayBuffer()).byteLength).toBeGreaterThan(0)
        }
        expect((await peer.request('/api/v1/me', 'PATCH', { avatarUrl })).status).toBe(400)
        expect((await other('auth/me', { avatarUrl })).status).toBe(400)
        const raw = await write('media/upload', form(data, 'avatar'))
        expect(raw.status).toBe(400)
        const created = await (await owner.request('/account/avatar', 'POST', form(data))).json()
        expect(Object.keys(created)).toEqual(['avatarUrl'])
        expect(
          (await write('auth/me', { avatarUrl: created.avatarUrl, displayName: 'One name' }))
            .status,
        ).toBe(200)
        expect(await (await peer.request('/api/v1/creators/' + owner.id)).json()).toMatchObject({
          name: 'One name',
          avatarUrl: created.avatarUrl,
        })
        expect((await other('auth/me', { avatarUrl: created.avatarUrl })).status).toBe(400)
        const ordinary = await (await write('media/upload', form(data))).json()
        expect(ordinary.url).toMatch(/\/uploads\//)
        expect((await write('auth/me', { avatarUrl: ordinary.signedUrl })).status).toBe(400)
        expect((await write('auth/me', { avatarUrl: ordinary.url })).status).toBe(400)
        expect((await write('media/avatar' + ordinary.url)).status).toBe(404)
        expect((await other('media/' + encodeURIComponent(ordinary.url))).status).toBe(404)
        const team = await (
          await owner.request('/servers', 'POST', { name: 'Private avatar test' })
        ).json()
        const spacePath = 'servers/' + team.id
        const icon = await write(spacePath, { iconUrl: created.avatarUrl, bannerUrl: ordinary.url })
        expect(icon.status).toBe(200)
        expect((await icon.json()).iconUrl).toBe(created.avatarUrl)
        expect((await write(spacePath, { iconUrl: ordinary.url })).status).toBe(400)
        expect((await full.request(created.avatarUrl)).status).toBe(200)
        const foreign = await (await other('media/upload', form(data))).json()
        expect((await write(spacePath, { bannerUrl: foreign.signedUrl })).status).toBe(403)
        const peerIcon = await (await peer.request('/account/avatar', 'POST', form(data))).json()
        expect((await write(spacePath, { iconUrl: peerIcon.avatarUrl })).status).toBe(400)
        const [room] = await (await owner.request('/servers/' + team.id + '/channels')).json()
        const dao = container.resolve('messageDao')
        const message = await dao.create({
          channelId: room.id,
          authorId: owner.id,
          content: 'Private photo',
        })
        const attachment = await dao.createAttachment({
          messageId: message!.id,
          filename: 'private.png',
          contentType: 'image/png',
          url: ordinary.url,
          size: data.byteLength,
        })
        expect((await write('media/' + attachment!.id)).status).toBe(404)
        const link = 'attachments/' + attachment!.id + '/media-url?disposition=attachment'
        expect((await other(link)).status).toBe(403)
        const access = await write(link)
        expect(access.status).toBe(200)
        const { url: path } = await access.json()
        expect(path).toMatch(/^\/api\/media\/signed\//)
        expect(Buffer.from(await (await full.request(path)).arrayBuffer())).toEqual(data)
        expect((await patch(null)).status).toBe(200)
        expect((await (await write('auth/me')).json()).avatarUrl).toBeNull()
      } finally {
        await db.delete(users).where(inArray(users.id, [owner.id, peer.id]))
        await close()
      }
    })

    it('migrates only existing identity refs and keeps the creator projection in sync', async () => {
      const close = await bucket()
      const fixture = await accountFixture('https://hub.localhost')
      const q = fixture.client
      const user = randomUUID(),
        space = randomUUID()
      const { container } = businessFixture()
      const media = new MediaService({
        db: fixture.db,
        logger: container.resolve('logger'),
        messageDao: container.resolve('messageDao'),
        policyService: container.resolve('policyService'),
      })
      try {
        const pictureData = await picture()
        const image = async () =>
          media.upload(pictureData, 'profile.png', 'image/png', { kind: 'image' })
        const old = await image(),
          icon = await image(),
          privateUpload = await image()
        await q`CREATE TABLE servers(id uuid PRIMARY KEY, owner_id uuid NOT NULL, icon_url text)`
        await q`INSERT INTO users(id,username,email,password_hash,avatar_url) VALUES (${user},'original','original@example.test','disabled',${old.url})`
        expect(await q`select handle from account_profiles where user_id=${user}`).toEqual([
          { handle: 'original' },
        ])
        await q`INSERT INTO servers(id,owner_id,icon_url) VALUES (${space},${user},${'/api/media/avatar' + icon.url})`
        const migration = await readFile(
          new URL('../src/db/migrations/0188_account_avatars.sql', import.meta.url),
          'utf8',
        )
        // accountFixture creates the current schema. Apply the actual upgrade's data statements.
        for (const sql of migration.split('--> statement-breakpoint').slice(-2)) await q.unsafe(sql)
        const [row] =
          await q`select payload->>'avatarUrl' as path from platform_creators where id=${user}`
        expect(row!.path).toMatch(/^\/api\/avatars\//)
        const alias = row!.path.split('/').pop()
        const upgrade = await readFile(
          new URL('../src/db/migrations/0202_space_avatar_ids.sql', import.meta.url),
          'utf8',
        )
        await q.unsafe(upgrade)
        const [spaceRow] = await q`select icon_url from servers where id=${space}`
        expect(spaceRow!.icon_url).toMatch(/^\/api\/avatars\//)
        const spaceAlias = spaceRow!.icon_url.split('/').pop()
        for (const id of [alias, spaceAlias]) {
          const publicImage = await media.readAvatar(id)
          expect(publicImage.status).toBe(200)
          expect(publicImage.headers['Cache-Control']).toContain('no-store')
          await publicImage.body.cancel()
        }
        await q`UPDATE users SET avatar_url=null where id=${user}`
        await q`UPDATE servers SET icon_url=${privateUpload.url} where id=${space}`
        await q.unsafe(upgrade)
        expect((await q`select icon_url from servers where id=${space}`)[0]?.icon_url).toBe(
          privateUpload.url,
        )
        await expect(media.readAvatar(spaceAlias)).rejects.toMatchObject({ status: 404 })
        await expect(media.readAvatar(alias)).rejects.toMatchObject({ status: 404 })
      } finally {
        await fixture.close()
        await close()
      }
    })
  },
)
