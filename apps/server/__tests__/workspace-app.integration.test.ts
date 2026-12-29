import { installComputeOwners } from './fixtures/compute-owners'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { drizzle, PostgresJsPreparedQuery } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { expect, it, vi } from 'vitest'
import * as schema from '../src/db/schema'
import { appHost } from '../src/lib/application-contract'
import { docker } from '../src/lib/harness-docker'
import { applicationHost } from '../src/modules/applications/services/application-host.service'
import { appScheduler } from '../src/modules/applications/services/application-scheduler.service'
import { createApplicationSchema } from './fixtures/application-schema'
import { freePort } from './fixtures/loopback-port'

process.env.JWT_SECRET ??= 'workspace-app-tests'
const { createComputerControlHandler } = await import(
  '../src/modules/compute/routes/computer-control.handler'
)
const { deviceToken, withDevices } = await import('./fixtures/compute-auth')
it.skipIf(!process.env.SHADOW_TEST_APP)(
  'pins an app independently of a hosting and withdraws its domain on unpublish',
  async () => {
    const ns = 'app_' + randomUUID().replaceAll('-', '')
    const client = postgres(process.env.DATABASE_URL!, { connection: { search_path: ns } })
    const db = drizzle(client, { schema })
    const userId = randomUUID(),
      workspaceId = randomUUID(),
      id = randomUUID(),
      zone = ns.replace('_', '-') + '.test'
    const hostname = appHost(id, zone)
    const peers = new Map<string, number>()
    const host = applicationHost(
      db,
      zone,
      process.env.SHADOW_TEST_APP!,
      new Set([userId]),
      1,
      'local',
      peers,
    )
    const edge = applicationHost(db, zone, '', new Set(), 0, 'edge', peers)
    const name = 'shadow-app-' + id + '-1'
    try {
      await createApplicationSchema(client, ns)
      const visitor = randomUUID()
      await installComputeOwners(client, userId, visitor)
      await db
        .insert(schema.cloudComputers)
        .values({ id, userId, workspaceId, publicId: id, requestKey: 'one', requestDigest: 'one' })
      const seed = {
        userId,
        workspaceId,
        name: 'source',
        revision: 1,
        files: [
          {
            name: 'server.js',
            content: `require('http').createServer((req,res)=>{
                if(req.url!=='/hold')return res.end('first '+req.url)
                res.write('old ')
                const timer=setInterval(()=>{
                  if(require('fs').existsSync('/tmp/finish')){
                    clearInterval(timer)
                    res.end('complete')
                  }
                },50)
              }).listen(8080,'127.0.0.1')`,
          },
        ],
      }
      await db.insert(schema.sandboxSnapshots).values(seed)
      vi.stubEnv('SHADOW_APP_DOMAIN', zone)
      vi.stubEnv('SHADOW_APP_USERS', userId)
      vi.stubEnv('SHADOW_SANDBOX_CODE_USERS', userId)
      const api = withDevices(db, createComputerControlHandler(db, userId))
      const call = (data: object, method = 'PUT') =>
        api.request('/' + id + '/app', {
          method,
          headers: {
            Authorization: 'Bearer ' + deviceToken(userId),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(data),
        })
      expect((await call({ generation: 0, revision: 1, entry: '../server.js' })).status).toBe(400)
      const req = { generation: 0, revision: 1, entry: 'server.js' }
      expect((await call(req)).status).toBe(202)
      expect((await call(req)).status).toBe(409)
      await db.insert(schema.sandboxSnapshots).values({ ...seed, revision: 2, files: [] })
      host.server.listen(0, '127.0.0.1')
      await once(host.server, 'listening')
      const workerAddress = host.server.address()
      if (!workerAddress || typeof workerAddress === 'string') throw Error()
      peers.set('local', workerAddress.port)
      edge.server.listen(0, '127.0.0.1')
      await once(edge.server, 'listening')
      await edge.reconcile()
      const address = edge.server.address()
      if (!address || typeof address === 'string') throw Error()
      const base = 'http://127.0.0.1:' + address.port
      const allow = (domain: string) => fetch(base + '/_allow?domain=' + domain)
      expect((await allow('unknown.' + zone)).status).toBe(404)
      const check = () =>
        vi.waitFor(
          async () => {
            await host.reconcile()
            expect((await allow(hostname)).status).toBe(200)
          },
          { timeout: 30000, interval: 500 },
        )
      await check()
      const get = () =>
        execFileSync('docker', ['inspect', '--format', '{{.Id}}', name], {
          encoding: 'utf8',
        }).trim()
      const cid = get()
      const { request } = await import('node:http')
      async function page() {
        return new Promise<string>((resolve, reject) =>
          request(base + '/hello', { headers: { Host: hostname } }, (res) => {
            let s = ''
            res.on('data', (c) => {
              s += c
            })
            res.on('end', () => resolve(s))
          })
            .on('error', reject)
            .end(),
        )
      }
      expect(await page()).toBe('first /hello')
      if (process.env.SHADOW_TEST_CADDY) {
        const tlsPort = await freePort()
        const home = await mkdtemp(join(tmpdir(), 'shadow-tls-'))
        const certs = join(home, 'certs')
        const conf = join(home, 'Caddyfile')
        await writeFile(
          conf,
          `{
 admin off
 skip_install_trust
 storage file_system {
  root "${certs}"
 }
 local_certs
 auto_https disable_redirects
 on_demand_tls {
 ask ${base}/_allow
 }
}
https://:${tlsPort} {
 bind 127.0.0.1
 tls {
 on_demand
 }
 reverse_proxy 127.0.0.1:${address.port}
}`,
        )
        const caddy = spawn(process.env.SHADOW_TEST_CADDY, ['run', '--config', conf], {
          env: { ...process.env, HOME: home, XDG_DATA_HOME: home, XDG_CONFIG_HOME: home },
          stdio: 'ignore',
        })
        try {
          const { execFile } = await import('node:child_process')
          const { promisify } = await import('node:util')
          await vi.waitFor(
            async () => {
              const { stdout } = await promisify(execFile)('curl', [
                '--noproxy',
                '*',
                '-sSf',
                '--cacert',
                join(certs, 'pki/authorities/local/root.crt'),
                '--max-time',
                '4',
                '--resolve',
                hostname + ':' + tlsPort + ':127.0.0.1',
                'https://' + hostname + ':' + tlsPort + '/hello',
              ])
              expect(stdout).toBe('first /hello')
            },
            { timeout: 12000, interval: 600 },
          )
        } finally {
          if (caddy.exitCode === null && caddy.signalCode === null) {
            const exit = once(caddy, 'close')
            caddy.kill()
            await exit
          }
          await rm(home, { recursive: true, force: true })
        }
      }
      if (process.env.SHADOW_TEST_APP_ORPHAN === '1') {
        // A real coordinator loss, no simulated DB timestamps or cleanup calls.
        const running = () => docker('inspect', '--format', '{{.State.Running}}', cid)
        const renewAt = Date.now()
        await host.renew()
        await vi.waitFor(async () => expect(await running()).toBe('false'), {
          interval: 600,
          timeout: 30000,
        })
        expect(Date.now() - renewAt).toBeGreaterThan(18000)
      }
      await docker('rm', '-f', cid)
      await check()
      expect(get()).not.toBe(cid)
      // A bad build must leave existing traffic on the last successful release.
      await db.insert(schema.sandboxSnapshots).values({
        ...seed,
        revision: 3,
        files: [{ name: 'server.js', content: "console.error('bad release');process.exit(1)" }],
      })
      expect((await call({ ...req, generation: 1, revision: 3 })).status).toBe(202)
      await host.reconcile()
      expect(await page()).toBe('first /hello')
      const state = async () => (await db.select().from(schema.cloudComputers))[0]!
      await vi.waitFor(
        async () => {
          await host.reconcile()
          expect((await state()).appFailed).toBe(2)
        },
        { timeout: 15000, interval: 300 },
      )
      expect(await page()).toBe('first /hello')
      const logs = async (owner: string) =>
        api.request('/' + id + '/app/logs', {
          headers: { Authorization: 'Bearer ' + deviceToken(owner) },
        })
      expect(await (await logs(userId)).text()).toContain('bad release')
      expect((await logs(visitor)).status).toBe(403)
      await db.insert(schema.sandboxSnapshots).values({
        ...seed,
        revision: 4,
        files: [{ name: 'server.js', content: seed.files[0]!.content.replace('first', 'second') }],
      })
      expect((await call({ ...req, generation: 2, revision: 4 })).status).toBe(202)
      const waitPage = async (expected: string) =>
        vi.waitFor(
          async () => {
            await host.reconcile()
            expect(await page()).toBe(expected + ' /hello')
          },
          { timeout: 20000, interval: 300 },
        )
      await host.reconcile()
      expect(await page()).toBe('first /hello')
      const held = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
        request(base + '/hold', { headers: { Host: hostname } }, resolve)
          .on('error', reject)
          .end()
      })
      const prior = get()
      // Simulate a delayed PostgreSQL acknowledgement. The new route must
      // work after commit even before the reconciler sees UPDATE ... RETURNING.
      const during: string[] = []
      const original = PostgresJsPreparedQuery.prototype.execute
      const delayed = vi
        .spyOn(PostgresJsPreparedQuery.prototype, 'execute')
        .mockImplementation(async function (
          this: InstanceType<typeof PostgresJsPreparedQuery>,
          params,
        ) {
          const result = await original.call(this, params)
          const text = this.getQuery().sql
          if (
            text.startsWith('update "cloud_computers"') &&
            text.includes('"app_active"') &&
            text.includes('returning')
          ) {
            const [pointer] =
              await client`select app_active->>'generation' as active from cloud_computers where id=${id}`
            if (pointer?.active === '3') during.push(await page())
          }
          return result
        })
      try {
        await waitPage('second')
        expect(during).toEqual(['second /hello'])
      } finally {
        delayed.mockRestore()
      }
      await host.reconcile()
      await docker('exec', prior, 'touch', '/tmp/finish')
      let body = ''
      for await (const chunk of held) body += chunk
      expect(body).toBe('old complete')
      await host.reconcile()
      expect(await docker('ps', '-aq', '--filter', 'id=' + prior)).toBe('')
      expect((await call({ generation: 3, rollbackTo: 2 }, 'POST')).status).toBe(409)
      expect((await call({ generation: 3, rollbackTo: 1 }, 'POST')).status).toBe(202)
      expect((await call({ generation: 3, rollbackTo: 1 }, 'POST')).status).toBe(409)
      await waitPage('first')
      await host.reconcile()
      // A second daemon takes over the pinned snapshot only after lease expiry.
      const standby = applicationHost(
        db,
        zone,
        process.env.SHADOW_TEST_APP!,
        new Set([userId]),
        1,
        'standby',
      )
      standby.server.listen(0, '127.0.0.1')
      await once(standby.server, 'listening')
      try {
        const addr = standby.server.address()
        if (!addr || typeof addr === 'string') throw Error()
        peers.set('standby', addr.port)
        await standby.reconcile()
        expect((await state()).appNode).toBe('local')
        await db.update(schema.cloudComputers).set({ appUntil: new Date(0) })
        await host.renew()
        expect((await allow(hostname)).status).toBe(404)
        await vi.waitFor(
          async () => {
            await standby.reconcile()
            expect(await page()).toBe('first /hello')
          },
          { timeout: 20000, interval: 300 },
        )
        await host.reconcile()
        expect((await state()).appNode).toBe('standby')
        expect(await page()).toBe('first /hello')
        expect((await call({ generation: 4 }, 'DELETE')).status).toBe(202)
        await standby.reconcile()
      } finally {
        standby.server.close()
      }

      expect((await allow(hostname)).status).toBe(404)
      await host.reconcile()
      expect(
        await db.select().from(schema.cloudComputers).where(eq(schema.cloudComputers.id, id)),
      ).toMatchObject([{ app: null, appLogs: [], appHistory: [], appActive: null }])
      const a = appScheduler(db, 'a', zone, new Set([userId]), 1)
      const b = appScheduler(db, 'b', zone, new Set([userId]), 1)
      for (let i = 0; i < 3; i++) {
        const key = randomUUID()
        await db.insert(schema.cloudComputers).values({
          id: key,
          userId,
          publicId: key,
          workspaceId: randomUUID(),
          requestKey: key,
          requestDigest: key,
          appGeneration: 1,
          app: { domain: appHost(key, zone), revision: 1, entry: 'server.js' },
        })
      }
      const machine = { daemon: 'scheduling', cpu: 4, memoryMiB: 4096, diskMiB: 2048 }
      const [left, right] = await Promise.all([a.claim(machine), b.claim(machine)])
      expect(left).toHaveLength(1)
      expect(right).toHaveLength(1)
      expect(left[0]?.id).not.toBe(right[0]?.id)
      await a.release(left[0]!.id)
      const next = await a.claim(machine)
      expect(next).toHaveLength(1)
      expect([left[0]?.id, right[0]?.id]).not.toContain(next[0]?.id)
    } finally {
      edge.server.close()
      host.server.close()
      for (const version of ['1', '2', '3', '4', '4-standby'])
        await docker('rm', '-f', 'shadow-app-' + id + '-' + version).catch(() => {})
      await client.unsafe('drop schema if exists ' + ns + ' cascade')
      await client.end()
      vi.unstubAllEnvs()
    }
  },
  90000,
)
