import { randomUUID } from 'node:crypto'
import { ShadowPlatformClient } from '@shadowob/sdk'
import JSZip from 'jszip'
import { expect, it, vi } from 'vitest'
import { sandboxSnapshots } from '../src/db/schema'
import { encodeSnapshot, workspaceClient } from '../src/lib/workspace-objects'
import { accountFixture } from './fixtures/account-site'
import { installHostedApps } from './fixtures/hosted-apps'

const origin = 'https://hub.localhost'
it.runIf(process.env.SHADOW_TEST_RUSTFS === '1')(
  'hosts a private ZIP or revision, pins only selected bytes and releases quota after the last revocation',
  async () => {
    const rust = workspaceClient(),
      bucket = 'hosted-test-' + randomUUID()
    const site = await accountFixture(origin)
    try {
      await installHostedApps(site.client)
      await rust.makeBucket(bucket)
      vi.stubEnv('SHADOW_WORKSPACE_BUCKET', bucket)
      async function actor() {
        let cookie = ''
        const client = new ShadowPlatformClient(origin, async (input, init) => {
          const req = new Request(input, init)
          if (cookie) req.headers.set('cookie', cookie)
          const response = await site.app.fetch(req)
          cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie
          return response
        })
        const { user } = await client.signUp({
          name: 'Creator',
          email: randomUUID() + '@example.test',
          password: randomUUID(),
        })
        const play = async (path: string) =>
          site.app.request(origin + path, {
            headers: { cookie, 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': 'iframe' },
          })
        return { user, client, play }
      }
      const { user, client, play } = await actor(),
        other = await actor()
      const page = '<button>fixture</button><script src="./ui.js"></script>'
      const js = 'document.querySelector("button").textContent="ready"'
      const payload = await new JSZip()
        .file('index.html', page)
        .file('ui.js', js)
        .generateAsync({ type: 'base64' })
      const app = await client.createHostedApp({
        title: 'Preview',
        kind: 'app',
        source: { type: 'zip', base64: payload },
      })
      await expect(client.publishHostedApp(app.id)).rejects.toMatchObject({ status: 409 })
      expect((await other.play(app.playPath)).status).toBe(404)
      const response = await play(app.playPath)
      expect(response.status).toBe(200)
      expect(await response.text()).toContain(Buffer.from(js).toString('base64'))
      const workspaceId = randomUUID()
      const base = await encodeSnapshot(
        user.id,
        [
          { name: 'dist/index.html', content: page },
          { name: 'dist/ui.js', content: js },
          { name: 'outside.txt', content: 'private' },
        ],
        true,
      )
      await site.db
        .insert(sandboxSnapshots)
        .values({ ...base, userId: user.id, workspaceId, name: 'source', revision: 1 })
      const input = {
        title: 'Release',
        kind: 'game' as const,
        source: { type: 'workspace' as const, workspaceId, path: 'dist', revision: 1 },
      }
      await expect(other.client.createHostedApp(input)).rejects.toMatchObject({ status: 404 })
      await expect(
        client.createHostedApp({ ...input, source: { ...input.source, revision: 2 } }),
      ).rejects.toMatchObject({ status: 404 })
      const game = await client.createHostedApp(input)
      const [record] =
        await site.client`SELECT manifest FROM hosted_app_objects WHERE release_id=${game.id}`
      expect(record!.manifest.entries.map((e: { name: string }) => e.name).sort()).toEqual([
        'index.html',
        'ui.js',
      ])
      const games = await client.listHostedApps(null, { kind: 'game' })
      expect(games.items.map((g) => g.id)).toEqual([game.id])
      const first = await client.listHostedApps(null, { limit: 1 })
      const next = await client.listHostedApps(first.nextCursor, { limit: 1 })
      expect(next.nextCursor).toBeNull()
      expect(first.items[0]!.id).not.toBe(next.items[0]!.id)
      await site.client`DELETE FROM sandbox_snapshots WHERE user_id=${user.id}`
      const used = async () =>
        Number(
          (await site.client`SELECT bytes FROM workspace_usage WHERE user_id=${user.id}`)[0]
            ?.bytes ?? 0,
        )
      const size = Buffer.byteLength(page) + Buffer.byteLength(js)
      expect(await used()).toBe(size)
      await client.deleteHostedApp(app.id)
      expect(await used()).toBe(size)
      expect((await play(game.playPath)).status).toBe(200)
      await client.publishHostedApp(game.id)
      await expect(other.client.getHostedApp(game.id)).rejects.toMatchObject({ status: 404 })
      vi.stubEnv('SHADOW_WORKSPACE_QUOTA_BYTES', String(size))
      await expect(
        client.createHostedApp({
          kind: 'app',
          title: 'Overflow',
          source: { type: 'html', html: '<p>extra</p>' },
        }),
      ).rejects.toMatchObject({ status: 413 })
      await client.deleteHostedApp(game.id)
      expect((await play(game.playPath)).status).toBe(404)
      expect(await used()).toBe(0)
    } finally {
      vi.unstubAllEnvs()
      await site.close()
      if (await rust.bucketExists(bucket)) {
        for await (const object of rust.listObjectsV2(bucket, '', true))
          if (object.name) await rust.removeObject(bucket, object.name)
        await rust.removeBucket(bucket)
      }
    }
  },
  60000,
)
