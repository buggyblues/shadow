import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import * as schema from '../src/db/schema'
import { docker } from '../src/lib/harness-docker'
import { workspaceClient } from '../src/lib/workspace-objects'
import { consumeAccess } from '../src/modules/compute/services/computer-access.service'
import {
  advertiseAccess,
  pulseComputer,
  reserveComputer,
} from '../src/modules/compute/services/workstation.service'
import { readSnapshot } from '../src/modules/storage/services/sandbox-workspace.service'
import { lockOwner } from '../src/modules/storage/services/workspace-quota.service'
import { accessGateway } from '../src/ws/computer-access.gateway'
import { accessIsolation } from './fixtures/access-container'
import { installComputeOwners } from './fixtures/compute-owners'
import { installWorkspaceAccounting } from './fixtures/workspace-accounting'

process.env.JWT_SECRET ??= 'test-workstation-only'
const { createComputerControlHandler } = await import(
  '../src/modules/compute/routes/computer-control.handler'
)
const { deviceToken, withDevices } = await import('./fixtures/compute-auth')
const samples = Number(process.env.SHADOW_WORKSTATION_SAMPLES ?? 1)

it.skipIf(!process.env.SHADOW_TEST_ACCESS || process.env.SHADOW_TEST_RUSTFS !== '1')(
  'opens an independent Linux project, fences access, synchronizes, sleeps, restarts and recovers without Harness credentials',
  async () => {
    const ns = 'machine_' + randomUUID().replaceAll('-', '')
    const client = postgres(process.env.DATABASE_URL!, { connection: { search_path: ns } })
    const db = drizzle(client, { schema })
    const daemon = await docker('info', '--format', '{{.ID}}')
    const userId = randomUUID(),
      other = randomUUID()
    const rust = workspaceClient(),
      bucket = 'shadow-machine-' + randomUUID()
    await rust.makeBucket(bucket)
    vi.stubEnv('SHADOW_WORKSPACE_BUCKET', bucket)
    const gateway = accessGateway(db, daemon, process.env.SHADOW_TEST_ACCESS!, new Set([userId]), 1)
    const sockets: WebSocket[] = []
    try {
      await client.unsafe('create schema ' + ns)
      await installComputeOwners(client, userId, other)
      for (const table of [
        'cloud_computers',
        'cloud_agent_turns',
        'cloud_agent_triggers',
        'cloud_application_sessions',
        'cloud_workstations',
        'cloud_computer_drives',
        'cloud_drive_plans',
        'cloud_compute_allocations',
        'cloud_access_nodes',
        'cloud_access_tickets',
        'cloud_hostings',
        'cloud_harness_leases',
        'cloud_harness_nodes',
        'cloud_studio_hostings',
        'cloud_harness_checkpoints',
        'cloud_hosting_revisions',
        'sandbox_snapshots',
        'cloud_sandbox_jobs',
      ])
        await client.unsafe(
          'create table ' + ns + '.' + table + ' (like public.' + table + ' including all)',
        )
      await installWorkspaceAccounting(client)
      gateway.server.listen(0, '127.0.0.1')
      await once(gateway.server, 'listening')
      const addr = gateway.server.address()
      if (!addr || typeof addr === 'string') throw Error('Missing gateway')
      vi.stubEnv(
        'SHADOW_ACCESS_ROUTES',
        JSON.stringify({ [daemon]: 'ws://127.0.0.1:' + addr.port + '/access' }),
      )
      vi.stubEnv('SHADOW_ACCESS_USERS', userId)
      vi.stubEnv('SHADOW_SANDBOX_CODE_USERS', userId)
      const api = withDevices(db, createComputerControlHandler(db, userId + ',' + other, ''))
      const request = (url: string, body?: object, actor = userId, key: string = randomUUID()) =>
        api.request(url, {
          method: !body ? 'GET' : url.endsWith('/runtime') ? 'PUT' : 'POST',
          headers: {
            Authorization: 'Bearer ' + deviceToken(actor),
            'Content-Type': 'application/json',
            'Idempotency-Key': key,
          },
          body: body ? JSON.stringify(body) : undefined,
        })
      const spec = { cpu: 1, memoryMiB: 1536, diskMiB: 512, idleMinutes: 1 }
      const input = { name: 'Ready', launch: true, template: 'node', spec }
      expect((await request('/', input, other)).status).toBe(403)
      expect((await request('/', { ...input, spec: { ...spec, diskMiB: 2048 } })).status).toBe(400)
      const started = Date.now()
      const res = await request('/', input, userId, 'machine')
      expect(res.status).toBe(201)
      const { id, workspaceId } = (await res.json()) as { id: string; workspaceId: string }
      expect(await (await request('/', input, userId, 'machine')).json()).toEqual({
        id,
        workspaceId,
      })
      const action = (action: string, generation: number, extra?: object) =>
        request('/' + id + '/actions', { action, generation, ...extra })
      const view = async () =>
        (await (await request('/')).json()) as {
          computers: {
            runtime: { status: string; generation: number; ready: boolean; issue: string | null }
          }[]
        }
      const wait = async (status: string, machine = id) =>
        vi.waitFor(
          async () => {
            const [row] =
              await client`select phase,desired,generation,issue from cloud_workstations where computer_id=${machine}`
            expect(row).toMatchObject({ phase: status })
          },
          { timeout: 17500, interval: 80 },
        )
      const access = async (mode: string, machine = id) => {
        const ticket = await request('/' + machine + '/access', { mode })
        expect(ticket.status).toBe(201)
        return (await ticket.json()) as { url: string; protocol: string }
      }
      const files = async (machine = id) => {
        const { url, protocol } = await access('files', machine)
        const ws = new WebSocket(url, ['binary', protocol])
        sockets.push(ws)
        await once(ws, 'open')
        expect(await consumeAccess(db, daemon, protocol)).toBeUndefined()
        return async (op: string, path: string, text?: string) => {
          const response = once(ws, 'message', { signal: AbortSignal.timeout(8000) })
          ws.send(JSON.stringify({ op, path, data: text && Buffer.from(text).toString('base64') }))
          return JSON.parse((await response)[0].toString())
        }
      }
      await wait('ready')
      const [reservation] =
        await client`select token from cloud_workstations where computer_id=${id}`
      expect(await accessIsolation(reservation!.token)).toBe('256 none true 1000:1000')
      expect(await view()).toMatchObject({
        canLaunch: true,
        canHost: false,
        computers: [{ hosting: null, runtime: { generation: 1, ready: true, spec } }],
      })
      expect((await request('/' + id + '/access', { mode: 'files' }, other)).status).toBe(403)
      const rpc = await files()
      // Failing a second handshake must not destroy the already open disk.
      const rejected = await access('files')
      await client.unsafe(`create function deny_admission() returns trigger language plpgsql as $$
        begin raise exception 'admission unavailable'; end $$`)
      await client.unsafe(`create trigger deny_admission before update of last_active_at on cloud_workstations
        for each row when (old.expires_at=new.expires_at) execute function deny_admission()`)
      try {
        const denied = new WebSocket(rejected.url, ['binary', rejected.protocol])
        sockets.push(denied)
        denied.on('error', () => {})
        await vi.waitFor(() => expect(denied.readyState).toBe(WebSocket.CLOSED), { timeout: 4000 })
      } finally {
        await client.unsafe('drop trigger deny_admission on cloud_workstations')
      }
      expect(Buffer.from((await rpc('read', 'server.mjs')).data, 'base64').toString()).toContain(
        'createServer',
      )
      const initialMs = Date.now() - started
      expect((await action('destroy', 1)).status).toBe(409)
      const stale = await access('terminal')
      expect(await rpc('mkdir', '.project')).toEqual({ ok: true })
      expect(await rpc('write', '.project/result', 'before sleep')).toEqual({ ok: true })
      expect((await action('sleep', 1)).status).toBe(202)
      expect(await consumeAccess(db, daemon, stale.protocol)).toBeUndefined()
      expect((await action('wake', 1)).status).toBe(409)
      await wait('stopped')
      expect((await readSnapshot(db, userId, workspaceId))?.objects.map((o) => o.name)).toContain(
        '.project/result',
      )
      expect((await action('resize', 2, { spec: { ...spec, memoryMiB: 1792 } })).status).toBe(202)
      const wakes: number[] = [],
        syncs: number[] = []
      let gen = 3
      for (let i = 0; i < samples; i++) {
        const time = Date.now()
        expect((await action('wake', gen++)).status).toBe(202)
        await wait('ready')
        const clientFiles = await files()
        expect(
          Buffer.from((await clientFiles('read', '.project/result')).data, 'base64').toString(),
        ).toBe('before sleep')
        const terminal = await access('terminal')
        const pty = new WebSocket(terminal.url, ['binary', terminal.protocol])
        sockets.push(pty)
        let stdout = ''
        pty.on('message', (data) => {
          stdout += data.toString()
        })
        await once(pty, 'open')
        pty.send(JSON.stringify({ input: 'cat .project/result\n' }))
        await vi.waitFor(() => expect(stdout).toContain('before sleep'), {
          timeout: 8000,
          interval: 25,
        })
        wakes.push(Date.now() - time)
        const sync = Date.now()
        await clientFiles('write', 'sample-' + i, String(i))
        await vi.waitFor(
          async () =>
            expect(
              (await readSnapshot(db, userId, workspaceId))?.objects.some(
                (e) => e.name === 'sample-' + i,
              ),
            ).toBe(true),
          { timeout: 8000, interval: 60 },
        )
        syncs.push(Date.now() - sync)
        if (i + 1 < samples) {
          expect((await action('sleep', gen++)).status).toBe(202)
          await wait('stopped')
        }
      }
      if (samples > 1)
        process.stdout.write('workstation-ms ' + JSON.stringify({ initialMs, wakes, syncs }) + '\n')
      expect((await action('restart', gen++)).status).toBe(202)
      await wait('ready')
      const after = await files()
      expect(Buffer.from((await after('read', '.project/result')).data, 'base64').toString()).toBe(
        'before sleep',
      )
      // A failed final save must not discard the only live disk.
      await after('write', 'keep.txt', 'blocked')
      await client.unsafe(
        "create function deny_save() returns trigger language plpgsql as $$ begin raise exception 'object store unavailable'; end $$",
      )
      await client.unsafe(
        'create trigger block_save before insert on sandbox_snapshots for each row execute function deny_save()',
      )
      await after('write', 'uncommitted.txt', 'recover me')
      expect((await action('stop', gen++)).status).toBe(202)
      await vi.waitFor(
        async () =>
          expect((await view()).computers[0]?.runtime).toMatchObject({
            issue: 'save_failed',
            ready: true,
          }),
        { timeout: 10000 },
      )
      const repaired = await files()
      expect(
        Buffer.from((await repaired('read', 'uncommitted.txt')).data, 'base64').toString(),
      ).toBe('recover me')
      await client.unsafe('drop trigger block_save on sandbox_snapshots')
      await client`update cloud_workstations set last_active_at=now()-interval '2 minutes'`
      await delay(2000)
      await client`update cloud_workstations set last_active_at=now()-interval '2 minutes'`
      await wait('stopped')
      gen++
      expect((await view()).computers[0]?.runtime).toMatchObject({
        desired: 'sleeping',
        generation: gen,
      })
      expect(
        (await readSnapshot(db, userId, workspaceId))?.objects.some(
          (o) => o.name === 'uncommitted.txt',
        ),
      ).toBe(true)
      await advertiseAccess(db, 'replacement', 1, new Set([userId]), {
        cpu: 8,
        memoryMiB: 16384,
        diskMiB: 8192,
      })
      await client`update cloud_access_nodes set expires_at=now() where daemon=${daemon}`
      expect((await action('wake', gen++)).status).toBe(202)
      const lost = await reserveComputer(db, 'replacement')
      expect(lost?.id).toBe(id)
      await client`update cloud_workstations set expires_at=now() where computer_id=${id}`
      await client`delete from cloud_access_nodes where daemon='replacement'`
      await wait('ready')
      expect(await pulseComputer(db, lost!, true)).toBe('lost')
      expect((await action('stop', gen++)).status).toBe(202)
      await wait('stopped')
      expect((await action('destroy', gen)).status).toBe(200)
      expect((await view()).computers).toEqual([])
      const reused = (await (await request('/', { workspaceId })).json()) as { id: string }
      expect((await request('/' + reused.id + '/runtime', {})).status).toBe(201)
      expect((await request('/' + reused.id + '/runtime', {})).status).toBe(200)
      await wait('ready', reused.id)
      const beforeExit = await files(reused.id)
      let shutdown: Promise<boolean> | undefined
      await db.transaction(async (tx) => {
        // Hold the final commit across a pulse. A maintenance restart must
        // keep renewing until the acknowledged edit has reached RustFS.
        await lockOwner(tx, userId)
        expect(await beforeExit('write', 'last-edit.txt', 'save on shutdown')).toEqual({ ok: true })
        shutdown = gateway.shutdown()
        expect(gateway.shutdown()).toBe(shutdown)
        expect(gateway.server.listening).toBe(false)
        const [before] =
          await client`select expires_at::text as expiry from cloud_workstations where computer_id=${reused.id}`
        await vi.waitFor(
          async () => {
            const [row] = await client`select expires_at>${before!.expiry}::timestamptz as renewed
            from cloud_workstations where computer_id=${reused.id}`
            expect(row?.renewed).toBe(true)
          },
          { timeout: 6500, interval: 100 },
        )
      })
      expect(await shutdown).toBe(true)
      expect(
        await client`select token,desired,phase from cloud_workstations where computer_id=${reused.id}`,
      ).toEqual([{ token: null, desired: 'running', phase: 'starting' }])
      expect(
        await client`select 1 from cloud_access_nodes where daemon=${daemon} and expires_at>clock_timestamp()`,
      ).toHaveLength(0)
      expect(
        (await readSnapshot(db, userId, workspaceId))?.objects.some(
          (e) => e.name === 'last-edit.txt',
        ),
      ).toBe(true)
    } finally {
      for (const ws of sockets) ws.terminate()
      gateway.close()
      await delay(300)
      await client.unsafe('drop schema if exists ' + ns + ' cascade')
      await client.end()
      for await (const obj of rust.listObjectsV2(bucket, '', true))
        if (obj.name) await rust.removeObject(bucket, obj.name)
      await rust.removeBucket(bucket)
      vi.unstubAllEnvs()
    }
  },
  90000 + samples * 16000,
)
