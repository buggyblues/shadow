import { execFile } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { resolve4 } from 'node:dns/promises'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { expect, it, vi } from 'vitest'
import * as schema from '../src/db/schema'
import { computerEgress, startEgress } from '../src/lib/computer-egress'
import type { AccessGrant } from '../src/modules/compute/services/computer-access.service'
import { retainsLogins, restoreHome, saveHome } from '../src/modules/compute/services/computer-home'

const image = process.env.SHADOW_TEST_PRIVATE_IMAGE
const run = promisify(execFile)
const docker = async (...args: string[]) =>
  (await run('docker', args, { timeout: 20000 })).stdout.trim()
async function guest() {
  return docker(
    'run',
    '--rm',
    '-d',
    '--network=none',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=128m,mode=1777',
    '--tmpfs=/work:rw,nosuid,nodev,size=64m,uid=1000,gid=1000,mode=0700',
    '--pull=never',
    '--entrypoint=sleep',
    image!,
    '90',
  )
}
it.skipIf(!image || !process.env.DATABASE_URL)(
  'recovers encrypted private home on a new offline computer and fences stale writers',
  async () => {
    const ns = 'private_' + randomUUID().replaceAll('-', '')
    const client = postgres(process.env.DATABASE_URL!, {
      connection: { search_path: ns },
      onnotice: () => {},
    })
    const db = drizzle(client, { schema })
    const dir = await mkdtemp(join(tmpdir(), 'home-test-'))
    const g: AccessGrant = {
      id: randomUUID(),
      workspaceId: randomUUID(),
      userId: randomUUID(),
      lease: randomUUID(),
      hostingId: null,
      mode: 'desktop',
      port: null,
      generation: 1,
      spec: { cpu: 1, memoryMiB: 1536, diskMiB: 512, idleMinutes: 0 },
    }
    let cid = ''
    try {
      await writeFile(join(dir, 'key'), randomBytes(32), { mode: 0o600 })
      vi.stubEnv('SHADOW_PRIVATE_HOME_KEY_FILE', join(dir, 'key'))
      await client.unsafe('create schema ' + ns)
      for (const table of ['cloud_computers', 'cloud_workstations', 'cloud_private_home_policy'])
        await client.unsafe(`create table ${ns}.${table} (like public.${table} including all)`)
      await client.unsafe(
        await readFile(
          new URL('../src/db/migrations/0155_computer_private_home.sql', import.meta.url),
          'utf8',
        ),
      )
      await client`insert into cloud_computers(id,user_id,public_id,workspace_id,request_key,request_digest)
      values(${g.id},${g.userId},'home',${g.workspaceId},${randomUUID()},${'a'.repeat(64)})`
      await client`insert into cloud_workstations(computer_id,desired,phase,cpu,memory_mib,disk_mib,idle_minutes,daemon,token,epoch,expires_at)
      values(${g.id},'running','ready',1,1536,512,0,'local',${g.lease},1,now()+interval '2 minutes')`
      await client`update cloud_workstations set retain_home=true`
      expect(await retainsLogins(db, g)).toBe(true)
      cid = await guest()
      await restoreHome(db, g, cid)
      await docker(
        'exec',
        cid,
        'python3',
        '-I',
        '-c',
        `from pathlib import Path
import sqlite3
base=Path('/tmp/home')
d=base/'.browser/Default'
d.mkdir(parents=True)
db=sqlite3.connect(d/'Cookies')
db.execute('create table fixture(value text)')
db.execute("insert into fixture values ('private-login')")
db.commit()
(base/'.config/gh').mkdir(parents=True)
(base/'.config/gh/hosts.yml').write_text('hello')
(base/'.config/glab-cli').symlink_to(base/'.config/gh/hosts.yml')
(base/'.env').write_text('excluded')
Path('/work/public').write_text('workspace')`,
      )
      await saveHome(db, g, cid)
      await expect(saveHome(db, { ...g, lease: randomUUID() }, cid)).rejects.toThrow(
        'lease changed',
      )
      await docker('rm', '-f', cid)
      await client`update cloud_workstations set retain_home=true`
      expect(await retainsLogins(db, g)).toBe(true)
      cid = await guest()
      await restoreHome(db, g, cid)
      await docker(
        'exec',
        cid,
        'python3',
        '-I',
        '-c',
        `from pathlib import Path
import sqlite3
base=Path('/tmp/home')
assert not (base/'.config/glab-cli').exists() and not (base/'.env').exists()
assert (base/'.config/gh/hosts.yml').read_text()=='hello' and not Path('/work/public').exists()
assert sqlite3.connect(base/'.browser/Default/Cookies').execute('select value from fixture').fetchone()[0]=='private-login'`,
      )
      await client`update cloud_computer_private_homes set sealed=set_byte(sealed,1,255-get_byte(sealed,1))`
      await expect(restoreHome(db, g, cid)).rejects.toThrow(/authenticat/)
      await client`update cloud_computers set destroyed_at=now() where id=${g.id}`
      expect(await client`select * from cloud_computer_private_homes`).toHaveLength(0)
    } finally {
      vi.unstubAllEnvs()
      if (cid) await docker('rm', '-f', cid).catch(() => {})
      await client.unsafe('drop schema if exists ' + ns + ' cascade')
      await client.end()
      await rm(dir, { recursive: true, force: true })
    }
  },
  60000,
)

it.skipIf(!image || process.env.SHADOW_TEST_PUBLIC_HTTPS !== '1')(
  'passes a TLS request over the isolated bridge, denies unlisted and revoked requests',
  async () => {
    const host = 'registry.npmjs.org'
    const grant = { id: randomUUID(), userId: randomUUID() }
    const p = computerEgress(
      grant,
      JSON.stringify({
        [grant.id]: {
          userId: grant.userId,
          bytes: 1048576,
          destinations: { [host]: (await resolve4(host))[0] },
        },
      }),
    )!
    const cid = await guest()
    let live = true
    try {
      const stop = await startEgress(cid, p, () => live)
      const probe = (name: string) =>
        docker(
          'exec',
          cid,
          'python3',
          '-I',
          '-c',
          `import http.client,sys
c=http.client.HTTPSConnection('127.0.0.1',3128,timeout=7)
c.set_tunnel(sys.argv[1],443)
c.request('HEAD','/react/latest')
print(c.getresponse().status)`,
          name,
        )
      try {
        expect(await probe(host)).toBe('200')
        await expect(probe('unlisted.invalid')).rejects.toThrow()
        live = false
        await expect(probe(host)).rejects.toThrow()
      } finally {
        stop()
      }
    } finally {
      await docker('rm', '-f', cid)
    }
  },
  40000,
)
