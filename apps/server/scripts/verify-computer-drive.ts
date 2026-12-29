// Operator-only Linux smoke test. Two fresh, unrelated volumes in an
// isolated directory, no DB, account, user workspace or model access.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, rmdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { type DriveBinding, driveConfig, mountDrive, offlineDrive } from '../src/lib/computer-drive'
import { docker } from '../src/lib/harness-docker'

if (process.argv.slice(2).join() !== '--isolated-test') throw Error('Require --isolated-test')
const node = await driveConfig()
const cfg = { ...node, root: await mkdtemp(join(node.root, 'test-')) }
const daemon = await docker('info', '--format', '{{.ID}}')
const drives = ['alpha', 'beta'].map((label) => ({
  label,
  live: true,
  key: randomBytes(32),
  d: {
    disk: randomUUID(),
    user: randomUUID(),
    computer: randomUUID(),
    workspace: randomUUID(),
    mib: 32,
    files: 6000,
    daemon,
  } satisfies DriveBinding,
}))
type Fixture = (typeof drives)[number]
type Attached = Awaited<ReturnType<typeof mountDrive>>
const open = (f: Fixture, min = 0) => mountDrive(cfg, f.d, min, f.key, () => f.live)
async function guest(v: Attached, script: string, marker: string) {
  return docker(
    'run',
    '--rm',
    '--pull=never',
    '--network=none',
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--user',
    v.uid + ':' + v.gid,
    '--memory=128m',
    '--cpus=0.45',
    '--ulimit',
    'core=0:0',
    '--pids-limit=24',
    '--tmpfs',
    '/work:rw,nosuid,nodev,size=20m,mode=1777',
    ...v.args,
    '--entrypoint',
    'python3',
    v.image,
    '-I',
    '-c',
    script,
    marker,
  )
}
const verify = `
import os,pathlib,sys
p=pathlib.Path('/projects')
assert os.getuid()!=0 and os.getgid()!=0 and os.path.ismount(p.resolve())
assert not os.statvfs(p).f_flag&os.ST_RDONLY and os.statvfs('/mnt/ninoid').f_flag&os.ST_RDONLY
assert not any(os.path.exists(x) for x in ['/dev/fuse','/var/run/docker.sock','/mnt/ninoid/disk.db','/mnt/ninoid/writer.lock'])
assert not any('KEY' in k or 'TOKEN' in k or 'SHADOW' in k for k in os.environ)
assert os.listdir('/mnt/ninoid')==['projects'] and os.listdir('/sys/class/net')==['lo']
marker='tenant-'+sys.argv[1]+'-confidential'
`
const write =
  verify +
  `
import errno,time,json
assert not list(p.iterdir())
(p/'private').write_text(marker)
def bench(root):
    start=time.monotonic()
    with (root/'blob').open('wb') as f:
        f.write(b'z'*(8<<20))
        f.flush()
        os.fsync(f)
    big=time.monotonic()
    for i in range(1000):
        (root/str(i)).write_bytes(b'package')
    end=time.monotonic()
    for i in range(1000):
        assert (root/str(i)).read_bytes()==b'package'
    return [round(t*1000,1) for t in (big-start,end-big,time.monotonic()-end)]
print(json.dumps([bench(pathlib.Path('/work')),bench(p)]))
if sys.argv[1]=='alpha':
    try:
        with (p/'full').open('wb') as f:f.truncate(33<<20)
    except OSError as e:assert e.errno==errno.ENOSPC
    else:raise AssertionError()
else:
    (p/'still-here').write_bytes(b'ok')
`
const read =
  verify +
  `
assert (p/'private').read_text()==marker
assert (p/'blob').read_bytes()==b'z'*(8<<20)
assert all((p/str(i)).read_bytes()==b'package' for i in range(1000))
assert (p/'still-here').exists()==(sys.argv[1]=='beta')
assert (p/'full').exists()==(sys.argv[1]=='alpha')
print('ok')
`

async function run(f: Fixture, other: Fixture) {
  const { d, key, label } = f
  await offlineDrive(cfg, d, 0, key, 'init')
  await assert.rejects(offlineDrive(cfg, d, 0, other.key, 'stats'))
  await assert.rejects(offlineDrive(cfg, { ...d, user: other.d.user }, 0, key, 'stats'))
  let v = await open(f)
  let elapsed: string
  try {
    await assert.rejects(open(f))
    elapsed = await guest(v, write, label)
    await v.barrier()
  } finally {
    await v.close()
  }
  const saved = await offlineDrive(cfg, d, 0, key, 'check')
  await assert.rejects(offlineDrive(cfg, d, saved.seq + 1, key, 'stats'))
  const raw = await readFile(join(cfg.root, d.disk, 'disk.db'))
  assert(!raw.includes(Buffer.from('tenant-' + label + '-confidential')))
  const before = performance.now()
  v = await open(f, saved.seq)
  const attachMs = Math.round(performance.now() - before)
  try {
    assert.equal(await guest(v, read, label), 'ok')
  } finally {
    await v.close()
  }
  v = await open(f, saved.seq)
  f.live = false
  await wait(1250)
  assert(!v.alive())
  await assert.rejects(v.barrier())
  await assert.rejects(v.close())
  await offlineDrive(cfg, d, saved.seq, key, 'check')
  console.log(JSON.stringify({ label, ms: JSON.parse(elapsed), attachMs, saved }))
}

try {
  const results = await Promise.allSettled(drives.map((f, i) => run(f, drives[1 - i]!)))
  for (const r of results) if (r.status === 'rejected') throw r.reason
  for (const { d } of drives) {
    const dir = join(cfg.root, d.disk)
    for (const file of await readdir(dir)) {
      assert(['writer.lock', 'disk.db', 'disk.db-shm', 'disk.db-wal'].includes(file))
      await unlink(join(dir, file))
    }
    await rmdir(dir)
  }
  await rmdir(cfg.root)
  console.log('Independent disks, permission boundaries, quotas, reconnect and fencing passed')
} finally {
  for (const f of drives) f.key.fill(0)
}
