import { installComputeOwners } from './fixtures/compute-owners'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { serve } from '@hono/node-server'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import { Hono } from 'hono'
import postgres from 'postgres'
import { expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import * as schema from '../src/db/schema'
import { workspaceClient } from '../src/lib/workspace-objects'
import { consumeAccess } from '../src/modules/compute/services/computer-access.service'
import { accessGateway } from '../src/ws/computer-access.gateway'
import { accessIsolation } from './fixtures/access-container'
import { installWorkspaceAccounting } from './fixtures/workspace-accounting'

process.env.JWT_SECRET ??= 'test-computer-only'
const { createComputerControlHandler } = await import(
  '../src/modules/compute/routes/computer-control.handler'
)
const { deviceToken, withDevices } = await import('./fixtures/compute-auth')

it.skipIf(!process.env.SHADOW_TEST_ACCESS)(
  'opens a PTY, files, loopback TCP, app preview and VNC under one revocable lease',
  async () => {
    const ns = 'access_' + randomUUID().replaceAll('-', '')
    const client = postgres(process.env.DATABASE_URL!, { connection: { search_path: ns } })
    const db = drizzle(client, { schema })
    const id = randomUUID(),
      userId = randomUUID(),
      workspaceId = randomUUID(),
      hostingId = randomUUID()
    const daemon = execFileSync('docker', ['info', '--format', '{{.ID}}'], {
      encoding: 'utf8',
    }).trim()
    const rust = process.env.SHADOW_TEST_RUSTFS === '1' ? workspaceClient() : null
    const bucket = 'shadow-access-' + randomUUID()
    if (rust) await rust.makeBucket(bucket)
    vi.stubEnv('SHADOW_WORKSPACE_BUCKET', rust ? bucket : '')
    const gateway = accessGateway(db, daemon, process.env.SHADOW_TEST_ACCESS!, new Set([userId]), 1)
    const sockets: WebSocket[] = []
    try {
      await client.unsafe('create schema ' + ns)
      const visitor = randomUUID()
      await installComputeOwners(client, userId, visitor)
      for (const table of [
        'cloud_access_tickets',
        'cloud_harness_checkpoints',
        'cloud_workstations',
        'cloud_computer_drives',
        'cloud_drive_plans',
        'cloud_compute_allocations',
        'cloud_access_nodes',
        'cloud_computers',
        'cloud_hostings',
        'cloud_harness_leases',
        'sandbox_snapshots',
        'cloud_sandbox_jobs',
      ])
        await client.unsafe(
          'create table ' + ns + '.' + table + ' (like public.' + table + ' including all)',
        )
      await installWorkspaceAccounting(client)
      await db.insert(schema.sandboxSnapshots).values({
        name: 'test',
        userId,
        workspaceId,
        revision: 1,
        files: [{ name: 'hello', content: 'hello world' }],
      })
      await db.insert(schema.hostings).values({
        id: hostingId,
        userId,
        name: 'test',
        daemon,
        desired: 'running',
        phase: 'ready',
        observedGeneration: 1,
        observedRevision: 1,
        heartbeatAt: new Date(),
      })
      await db.insert(schema.cloudComputers).values({
        id,
        userId,
        workspaceId,
        hostingId,
        seedRevision: 1,
        publicId: id,
        requestKey: 'one',
        requestDigest: 'one',
      })
      await db.insert(schema.harnessLeases).values({
        hostingId,
        daemon,
        token: randomUUID(),
        identity: 'test',
        expiresAt: new Date(Date.now() + 60000),
      })
      gateway.server.listen(0, '127.0.0.1')
      await once(gateway.server, 'listening')
      const addr = gateway.server.address()
      if (!addr || typeof addr === 'string') throw Error('No address')
      const url = 'ws://127.0.0.1:' + addr.port + '/access'
      vi.stubEnv('SHADOW_ACCESS_ROUTES', JSON.stringify({ [daemon]: url }))
      vi.stubEnv('SHADOW_ACCESS_USERS', userId)
      vi.stubEnv('SHADOW_SANDBOX_CODE_USERS', userId)
      const app = withDevices(db, createComputerControlHandler(db, userId, userId))
      const request = (mode: string, port?: number, user = userId) =>
        app.request('/' + id + '/access', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + deviceToken(user),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ mode, port }),
        })
      expect((await request('terminal', undefined, visitor)).status).toBe(403)
      expect((await request('port', 5900)).status).toBe(400)
      async function connect(mode: string, port?: number) {
        const res = await request(mode, port)
        expect(res.status).toBe(201)
        const ticket = (await res.json()) as { url: string; protocol: string }
        expect(ticket.url).toBe(url)
        expect(await consumeAccess(db, 'wrong-host', ticket.protocol)).toBeUndefined()
        const ws = new WebSocket(url, ['binary', ticket.protocol])
        sockets.push(ws)
        let output = ''
        ws.on('message', (data) => {
          output += data.toString()
        })
        await once(ws, 'open')
        expect(await consumeAccess(db, daemon, ticket.protocol)).toBeUndefined()
        return { ws, read: () => output }
      }
      const files = await connect('files')
      const [lease] =
        await client`select token from cloud_harness_leases where hosting_id=${hostingId}`
      expect(await accessIsolation(lease!.token, 1)).toBe('128 none true 1000:1000')
      const rpc = async (input: object) => {
        const reply = once(files.ws, 'message')
        files.ws.send(JSON.stringify(input))
        return JSON.parse((await reply)[0].toString())
      }
      expect(await rpc({ op: 'read', path: 'hello' })).toEqual({
        data: Buffer.from('hello world').toString('base64'),
      })
      expect(await rpc({ op: 'read', path: '../etc/passwd' })).toEqual({ error: true })
      expect(
        await rpc({
          op: 'write',
          path: 'index.html',
          data: Buffer.from('<h1>Shadow</h1>').toString('base64'),
        }),
      ).toEqual({ ok: true })
      const term = await connect('terminal')
      term.ws.send(JSON.stringify({ cols: 80, rows: 30 }))
      term.ws.send(
        JSON.stringify({
          input: 'stty size; cat hello; python3 -m http.server 8521 --bind 127.0.0.1\n',
        }),
      )
      await vi.waitFor(() => expect(term.read()).toContain('hello world'), { timeout: 5000 })
      expect(term.read()).toContain('30 80')
      if (rust) {
        expect(await rpc({ op: 'sync' })).toMatchObject({
          revision: 2,
          conflicts: [],
          reload: false,
        })
        expect(await rpc({ op: 'sync' })).toMatchObject({ revision: 2 })
        const [head] = await db
          .select()
          .from(schema.sandboxSnapshots)
          .where(eq(schema.sandboxSnapshots.revision, 2))
        expect(head?.manifest?.entries.map((e) => e.name).sort()).toEqual(['hello', 'index.html'])
        await db.insert(schema.sandboxSnapshots).values({
          name: 'test',
          userId,
          workspaceId,
          revision: 3,
          files: [
            { name: 'hello', content: 'external' },
            { name: 'new.txt', content: 'new' },
          ],
        })
        // Verify background pull without a client save request.
        await vi.waitFor(
          async () =>
            expect(await rpc({ op: 'read', path: 'new.txt' })).toMatchObject({
              data: Buffer.from('new').toString('base64'),
            }),
          { timeout: 6000, interval: 100 },
        )
        expect(await rpc({ op: 'sync' })).toMatchObject({ revision: 3, reload: false })
        expect(await rpc({ op: 'read', path: 'new.txt' })).toMatchObject({
          data: Buffer.from('new').toString('base64'),
        })
        expect(await rpc({ op: 'read', path: 'hello' })).toMatchObject({
          data: Buffer.from('external').toString('base64'),
        })
        expect(await rpc({ op: 'read', path: 'index.html' })).toEqual({ error: true })
        await rpc({
          op: 'write',
          path: 'index.html',
          data: Buffer.from('<h1>Shadow</h1>').toString('base64'),
        })
      }
      const tcp = await connect('port', 8521)
      tcp.ws.send(Buffer.from('GET / HTTP/1.0\r\n\r\n'))
      await vi.waitFor(() => expect(tcp.read()).toContain('<h1>Shadow</h1>'), { timeout: 7000 })
      // Exercise the actual local forwarding CLI and an authenticated API endpoint.
      const http = serve({
        fetch: new Hono().route('/api/cloud/computers', app).fetch,
        port: 0,
        hostname: '127.0.0.1',
      })
      await once(http, 'listening')
      const address = http.address()
      if (!address || typeof address === 'string') throw Error()
      const probe = createServer().listen(0, '127.0.0.1')
      await once(probe, 'listening')
      const bound = probe.address()
      if (!bound || typeof bound === 'string') throw Error()
      probe.close()
      await once(probe, 'close')
      const cli = spawn(
        process.execPath,
        ['--import', 'tsx', 'scripts/computer-forward.ts', id, '8521', String(bound.port)],
        {
          env: {
            ...process.env,
            SHADOW_ACCESS_TOKEN: deviceToken(userId),
            SHADOW_API_URL: 'http://127.0.0.1:' + address.port,
          },
        },
      )
      try {
        await Promise.race([
          once(cli.stdout, 'data'),
          once(cli, 'exit').then(() => {
            throw Error('CLI stopped')
          }),
        ])
        const appPage = await fetch('http://127.0.0.1:' + bound.port, {
          signal: AbortSignal.timeout(8000),
        })
        expect(await appPage.text()).toBe('<h1>Shadow</h1>')
      } finally {
        cli.kill()
        http.close()
      }
      const preview = await connect('preview', 8521)
      await vi.waitFor(() => expect(preview.read()).toContain('Shadow'), { timeout: 5000 })
      const vnc = await connect('desktop')
      await vi.waitFor(() => expect(vnc.read()).toContain('RFB 003.'), { timeout: 8000 })
      vnc.ws.send(Buffer.from('RFB 003.008\n'))
      await vi.waitFor(() => expect(vnc.read().length).toBeGreaterThan(12))
      const expired = (await (await request('terminal')).json()) as { protocol: string }
      await client.unsafe("update cloud_access_tickets set expires_at=now()-interval '1 second'")
      expect(await consumeAccess(db, daemon, expired.protocol)).toBeUndefined()
      const outstanding = (await (await request('terminal')).json()) as { protocol: string }
      await db
        .update(schema.harnessLeases)
        .set({ token: randomUUID() })
        .where(eq(schema.harnessLeases.hostingId, hostingId))
      expect(await consumeAccess(db, daemon, outstanding.protocol)).toBeUndefined()
      await vi.waitFor(() => expect(term.ws.readyState).toBe(WebSocket.CLOSED), { timeout: 7000 })
    } finally {
      for (const ws of sockets) ws.terminate()
      gateway.close()
      await sleep(300)
      await client.unsafe('drop schema if exists ' + ns + ' cascade')
      await client.end()
      if (rust) {
        for await (const e of rust.listObjectsV2(bucket, '', true))
          if (e.name) await rust.removeObject(bucket, e.name)
        await rust.removeBucket(bucket)
      }
      vi.unstubAllEnvs()
    }
  },
  60000,
)
