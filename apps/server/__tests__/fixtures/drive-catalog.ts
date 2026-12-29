// Opt-in Linux exercise. Only empty table shapes come from the application
// database. No live computer, credential, lease or drive is opened by the test.

import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { drizzle } from 'drizzle-orm/postgres-js'
import { Hono } from 'hono'
import postgres from 'postgres'
import * as schema from '../../src/db/schema'
import { docker } from '../../src/lib/harness-docker'
import { privateHomeControl } from '../../src/modules/compute/routes/private-home.handler'
import {
  type AttachedDrive,
  attachDrive,
  collectDrive,
  driveOffer,
  manageDrive,
} from '../../src/modules/compute/services/computer-drive.service'
import {
  advertiseAccess,
  reserveComputer,
} from '../../src/modules/compute/services/workstation.service'
import { installComputeOwners } from './compute-owners'

export async function driveCatalogFixture(migration: string, plans: string) {
  assert.ok(
    process.env.DATABASE_URL && process.env.SHADOW_DRIVE_IMAGE && process.env.SHADOW_DRIVE_BIN,
  )
  assert.ok(process.getuid?.() && process.platform === 'linux')
  const ns = 'drive_test_' + randomUUID().replaceAll('-', '')
  const client = postgres(process.env.DATABASE_URL, {
    connection: { search_path: ns },
    onnotice: () => {},
  })
  const db = drizzle(client, { schema })
  const base = await mkdtemp(join(await realpath(tmpdir()), 'drive-check-'))
  const root = join(base, 'volumes'),
    vault = join(base, 'archives'),
    key = join(base, 'key')
  const config = {
    SHADOW_WORKSPACE_BUCKET: ns,
    SHADOW_ACCESS_ROUTES: '{}',
    SHADOW_SANDBOX_CODE_USERS: '',
    SHADOW_ACCESS_USERS: '',
    SHADOW_DRIVE_ROOT: root,
    SHADOW_DRIVE_BACKUP_ROOT: vault,
    SHADOW_DRIVE_KEY_FILE: key,
    SHADOW_DRIVE_BUDGET_MIB: '600',
  }
  const before = Object.keys(config).map((k) => [k, process.env[k]] as const)
  let created = false
  const active = new Set<AttachedDrive>()
  try {
    await mkdir(root, { mode: 0o700 })
    await mkdir(vault, { mode: 0o700 })
    await writeFile(key, randomBytes(32), { mode: 0o600, flag: 'wx' })
    Object.assign(process.env, config)
    await client.unsafe('create schema ' + ns)
    created = true
    assert.equal((await client`select current_schema() as name`)[0]?.name, ns)
    for (const table of [
      'cloud_computers',
      'cloud_workstations',
      'cloud_studio_hostings',
      'cloud_hostings',
      'cloud_computer_private_homes',
      'cloud_harness_leases',
      'cloud_agent_triggers',
      'cloud_sandbox_jobs',
      'cloud_compute_allocations',
      'cloud_access_nodes',
    ]) {
      await client.unsafe(`create table ${ns}.${table} (like public.${table} including all)`)
    }
    // LIKE does not clone triggers or the ON DELETE foreign key. Install
    // the same drive schema used by the worker, without any public data.
    await client.unsafe(
      `alter table ${ns}.cloud_workstations drop column private_drive_id,drop column drive_logins`,
    )
    const ddl = migration.split('-- Applying this check')[0] ?? ''
    assert.ok(ddl?.includes('CREATE TRIGGER retire_computer_drive'))
    await client.unsafe(ddl)
    await client.unsafe(
      `alter table ${ns}.cloud_access_nodes drop column if exists drive_budget_mib,drop column if exists drive_free_mib`,
    )
    await client.unsafe(plans)
    const daemon = await docker('info', '--format', '{{.ID}}')
    const tenant = () => ({ daemon, user: randomUUID(), computer: randomUUID(), ws: randomUUID() })
    const a = tenant(),
      b = tenant(),
      c = tenant()
    await installComputeOwners(client, a.user, b.user, c.user)
    for (const t of [a, b, c]) {
      await client`insert into cloud_computers(id,user_id,public_id,workspace_id,request_key,request_digest)
        values(${t.computer},${t.user},${randomUUID()},${t.ws},${randomUUID()},${'a'.repeat(64)})`
      await client`insert into cloud_workstations(computer_id,desired,phase,cpu,memory_mib,disk_mib,idle_minutes)
        values(${t.computer},'sleeping','stopped',1,1536,512,0)`
    }
    const enroll = (t: typeof a) => manageDrive(db, t, { op: 'provision', mib: 32, files: 3000 })
    const op = (t: typeof a, op: 'check' | 'stats' | 'backup' | 'verify-backup' | 'recover') =>
      manageDrive(db, t, { op })
    await assert.rejects(enroll({ ...a, user: b.user }))
    // A kept browser sign-ins before enrolling the drive. Enrollment must
    // not silently opt into extra credential files or erase the prior copy.
    const anchor = randomUUID()
    const profile = randomBytes(48)
    await client`update cloud_workstations set retain_home=true,home_checkpoint=${anchor},
       home_saved_at=clock_timestamp() where computer_id=${a.computer}`
    await client`insert into cloud_computer_private_homes(computer_id,sealed) values(${a.computer},${profile})`
    await Promise.all([enroll(a), enroll(b)])
    await enroll(a)
    await assert.rejects(enroll(c), /capacity/)
    assert.equal((await client`select disk_id from cloud_computer_drives`).length, 2)
    const row = async (t: typeof a) => {
      const [r] = await client<
        { disk: string; checkpoint: string }[]
      >`select disk_id as disk,checkpoint from cloud_computer_drives where computer_id=${t.computer}`
      assert.ok(r && /^[0-9a-f-]{36}$/.test(r.disk))
      return r
    }
    const diskA = (await row(a)).disk,
      diskB = (await row(b)).disk
    assert.notEqual(diskA, diskB)
    const consent = async () => {
      const [r] = await client`select generation,drive_logins,home_checkpoint,sealed
        from cloud_workstations join cloud_computer_private_homes using(computer_id)
        where computer_id=${a.computer}`
      assert.ok(r)
      assert.equal(r.home_checkpoint, anchor)
      assert.deepEqual(r.sealed, profile)
      return r
    }
    const prior = await consent()
    assert.equal(prior.drive_logins, false)
    const personal = new Hono()
    personal.use('*', async (ctx, next) => {
      const account = {
        sessionId: randomUUID(),
        userId: a.user,
        username: 'tester',
        email: 'tester@example.test',
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 10000),
      }
      ctx.set('user', { ...account, typ: 'access', tokenKind: 'jwt' })
      ctx.set('platformAccount', account)
      await next()
    })
    personal.route('/', privateHomeControl(db, true))
    const extend = () =>
      personal.request('/' + a.computer + '/private-home', {
        method: 'PUT',
        body: JSON.stringify({ generation: prior.generation, action: 'retain' }),
      })
    assert.equal((await extend()).status, 200)
    assert.equal((await extend()).status, 409)
    assert.equal((await consent()).drive_logins, true)
    const users = new Set([a.user, b.user])
    const capacity = { cpu: 2, memoryMiB: 4096, diskMiB: 2048 }
    const otherDaemon = 'fixture-' + randomUUID()
    await client`update cloud_workstations set desired='running',phase='starting' where private_drive_id is not null`
    const offer = await driveOffer(daemon)
    assert.ok(offer)
    await advertiseAccess(db, otherDaemon, 2, users, capacity, offer)
    assert.equal(await reserveComputer(db, otherDaemon), undefined)
    await advertiseAccess(db, daemon, 2, users, capacity, offer)
    const claims = [await reserveComputer(db, daemon), await reserveComputer(db, daemon)]
    const ga = claims.find((g) => g?.userId === a.user),
      gb = claims.find((g) => g?.userId === b.user)
    assert.ok(ga && gb)
    for (const bad of [
      { userId: b.user },
      { workspaceId: b.ws },
      { lease: gb.lease },
      { generation: ga.generation - 1 },
    ]) {
      await assert.rejects(attachDrive(db, daemon, { ...ga, ...bad }, () => true))
    }
    await assert.rejects(op(a, 'backup'))
    async function connect(g: NonNullable<typeof ga>) {
      const v = await attachDrive(db, daemon, g, () => true)
      assert.ok(v)
      active.add(v)
      return v
    }
    const va = await connect(ga),
      vb = await connect(gb)
    assert.equal(va.logins, true)
    assert.equal(vb.logins, false)
    const guest = (v: AttachedDrive, task: string) =>
      docker(
        'run',
        '--rm',
        '--pull=never',
        '--network=none',
        '--read-only',
        '--cap-drop=ALL',
        '--security-opt',
        'no-new-privileges',
        '--memory=96m',
        '--pids-limit=12',
        '--cpus=.3',
        '--user',
        v.uid + ':' + v.gid,
        ...v.args,
        '--entrypoint',
        'python3',
        v.image,
        '-I',
        '-c',
        `from pathlib import Path\np=Path('/projects/test')\n${task}`,
      )
    await Promise.all([
      guest(va, "assert not p.exists();p.write_text('first')"),
      guest(vb, "assert not p.exists();p.write_text('second')"),
    ])
    await Promise.all([va.save(true), vb.save(true)])
    const seq = Number((await row(a)).checkpoint)
    assert.ok(seq > 0)
    await guest(va, "assert p.read_text()=='first';p.write_text('later')")
    await client`update cloud_workstations set expires_at=clock_timestamp()-interval '1 second' where computer_id=${a.computer}`
    await assert.rejects(va.save(true))
    await assert.rejects(va.close())
    active.delete(va)
    assert.equal(Number((await row(a)).checkpoint), seq)
    await guest(vb, "assert p.read_text()=='second'")
    await vb.close()
    active.delete(vb)
    await client`update cloud_workstations set token=null,epoch=null,expires_at=null,daemon=null,
       desired='sleeping',phase='stopped' where private_drive_id is not null`
    const saved = await op(a, 'backup')
    assert.ok(saved.seq > seq)
    const tree = (await readdir(root)).sort()
    assert.equal((await op(a, 'verify-backup')).seq, saved.seq)
    await assert.rejects(op(b, 'verify-backup'))
    assert.deepEqual((await readdir(root)).sort(), tree)
    assert.equal(await collectDrive(db, daemon, diskA), undefined)
    await assert.rejects(op(a, 'recover'))
    await rename(join(root, diskA), join(base, 'offline-test-copy'))
    await assert.rejects(enroll(a))
    assert.equal((await op(a, 'verify-backup')).used, 5)
    assert.equal((await readdir(root)).includes(diskA), false)
    await assert.rejects(op(a, 'check'))
    assert.equal((await op(a, 'recover')).seq, saved.seq)
    assert.equal((await op(a, 'check')).used, 5)
    assert.equal((await op(b, 'check')).used, 6)
    const { createComputerControlHandler } = await import(
      '../../src/modules/compute/routes/computer-control.handler'
    )
    const { deviceToken, withDevices } = await import('./compute-auth')
    const api = withDevices(db, createComputerControlHandler(db, [...users].join(','), ''))
    const destroy = (actor: string, confirm = false) =>
      api.request('/' + a.computer + '/actions', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + deviceToken(actor),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          action: 'destroy',
          generation: ga.generation,
          ...(confirm ? { deleteDrive: true } : {}),
        }),
      })
    assert.equal((await destroy(b.user, true)).status, 404)
    const guarded = await destroy(a.user)
    assert.equal(guarded.status, 409)
    assert.deepEqual(await guarded.json(), { error: 'drive_confirmation_required' })
    assert.equal((await destroy(a.user, true)).status, 200)
    assert.equal(
      (await client`select disk_id from cloud_computer_drives where disk_id=${diskA}`).length,
      0,
    )
    assert.equal(
      (await client`select disk_id from cloud_retired_drives where disk_id=${diskA}`).length,
      1,
    )
    await assert.rejects(op(a, 'recover'))
    assert.equal((await op(b, 'check')).used, 6)
    assert.equal(await collectDrive(db, otherDaemon, diskA), undefined)
    assert.equal(await collectDrive(db, daemon, diskB), undefined)
    const retired = await collectDrive(db, daemon, diskA)
    assert.ok(retired && retired.bytes > 0)
    assert.equal(await collectDrive(db, daemon, diskA), undefined)
    assert.ok(!(await readdir(root)).includes(diskA))
    assert.ok((await readdir(vault)).includes(diskA))
    assert.equal((await op(b, 'check')).used, 6)
    // One slot remains. Both callers have exactly the same account grants.
    const pair = [tenant(), tenant()]
    for (const x of pair) {
      await client`insert into cloud_computers(id,user_id,public_id,workspace_id,request_key,request_digest)
        values(${x.computer},${b.user},${randomUUID()},${x.ws},${randomUUID()},${'c'.repeat(64)})`
    }
    process.env.SHADOW_ACCESS_USERS = process.env.SHADOW_SANDBOX_CODE_USERS = [...users].join(',')
    process.env.SHADOW_ACCESS_ROUTES = JSON.stringify({ [daemon]: 'ws://127.0.0.1:3710/access' })
    const account = withDevices(db, createComputerControlHandler(db, [...users].join(','), ''))
    await client`insert into cloud_drive_plans values(${b.user},32,3000,2)`
    const create = (id: string) =>
      account.request('/' + id + '/runtime', {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer ' + deviceToken(b.user),
          'Content-Type': 'application/json',
        },
        body: '{}',
      })
    await advertiseAccess(db, daemon, 2, users, capacity)
    const unavailable = await create(pair[0]!.computer)
    assert.deepEqual(await unavailable.json(), { error: 'drive_unavailable' })
    await advertiseAccess(db, daemon, 2, users, capacity, offer)
    const results = await Promise.all(pair.map((t) => create(t.computer)))
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409])
    assert.deepEqual(await results.find((r) => r.status === 409)!.json(), { error: 'drive_limit' })
    const selected = pair[results.findIndex((r) => r.status === 201)]!
    assert.equal((await create(selected.computer)).status, 200)
    const [pending] =
      await client`select disk_id,pending,wrapped_key is null as blank from cloud_computer_drives where computer_id=${selected.computer}`
    assert.ok(pending?.pending && pending.blank)
    const grant = await reserveComputer(db, daemon)
    assert.ok(grant && grant.id === selected.computer)
    await assert.rejects(attachDrive(db, daemon, { ...grant, lease: ga.lease }, () => true))
    await assert.rejects(attachDrive(db, daemon, grant, () => false))
    const launched = await connect(grant)
    await guest(launched, "assert not p.exists();p.write_text('automatic')")
    await launched.close()
    active.delete(launched)
    const [sealed] =
      await client`select disk_id,pending,wrapped_key is not null as sealed from cloud_computer_drives where computer_id=${grant.id}`
    assert.ok(sealed?.sealed && !sealed.pending && sealed.disk_id !== pending.disk_id)
    await client`delete from cloud_drive_plans where user_id=${b.user}`
    const again = await connect(grant)
    await guest(again, "assert p.read_text()=='automatic'")
    await again.close()
    active.delete(again)
    assert.equal((await client`select disk_id from cloud_computer_drives`).length, 2)
    return 'ok: two owners, budget, node placement, login opt-in, fencing, isolated writes, backup, missing disk, deletion, fenced collection, concurrent default enrollment, replay, reopen'
  } finally {
    await Promise.allSettled([...active].map((v) => v.close()))
    for (const [k, v] of before) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    try {
      if (created) await client.unsafe('drop schema ' + ns + ' cascade')
    } finally {
      await client.end()
      // Never traverse a live/unknown export in cleanup.
      if (!(await readdir(root)).some((p) => p.startsWith('lease-')))
        await rm(base, { force: true, recursive: true })
    }
  }
}
