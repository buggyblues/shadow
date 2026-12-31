// Opt-in Linux test. Only the two fresh, short-lived guests created here are
// touched. No account, production computer or workspace credentials required.
import { strict as assert } from 'node:assert'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { computerEgress, egressArgs, startEgress } from '../src/lib/computer-egress'

const run = promisify(execFile)
async function docker(...args: string[]) {
  const { stdout } = await run('docker', args, { timeout: 25000, maxBuffer: 65536 })
  return stdout.trim()
}

// Simulate a frozen gateway: leave both pipes open and withhold the separate
// host-only pulse. A transport EOF must not be the reason for shutdown.
export async function verifyEgressWatchdog(bin: string) {
  const child = spawn(bin, ['relay'], {
    env: {
      NINOID_EGRESS_POLICY: JSON.stringify({
        bytes: 8192,
        denyCidrs: ['203.0.113.25/32'],
        denyDomains: [],
      }),
    },
    stdio: 'pipe',
    timeout: 14000,
  })
  const closed = once(child, 'exit')
  try {
    const ready = once(child.stderr, 'data').then(([out]) => String(out).trim())
    assert.equal(await Promise.race([ready, closed.then(() => 'exited')]), 'ready')
    // First survive longer than one lease, then stop renewing.
    for (let i = 0; i < 9; i++) {
      await delay(550)
      assert.equal(child.kill('SIGUSR1'), true)
    }
    const last = performance.now()
    const [code, signal] = await closed
    const elapsed = Math.round(performance.now() - last)
    assert.equal(signal, null)
    assert.equal(code, 1)
    assert.ok(elapsed >= 3700 && elapsed < 7000, 'unexpected egress lease duration')
    return elapsed
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    child.stdin.destroy()
  }
}

export async function verifyComputerNetwork(image: string, denyCidrs: string[]) {
  assert.match(image, /^sha256:[0-9a-f]{64}$/)
  assert.equal(
    await docker('image', 'inspect', '--format', '{{index .Config.Labels "shadow.egress"}}', image),
    'https-v1',
  )
  const guests: string[] = []
  const closers: Array<() => void> = []
  function permission(bytes: number, denyDomains: string[]) {
    const actor = { id: randomUUID(), userId: randomUUID() }
    const raw = JSON.stringify({
      [actor.id]: { userId: actor.userId, mode: 'public-https', bytes, denyCidrs, denyDomains },
    })
    assert.equal(computerEgress({ ...actor, userId: randomUUID() }, raw), undefined)
    assert.equal(computerEgress({ ...actor, id: randomUUID() }, raw), undefined)
    const p = computerEgress(actor, raw)
    assert.ok(p)
    return p
  }
  let active = true
  async function guest(p: ReturnType<typeof permission>, live: () => boolean) {
    const id = await docker(
      'run',
      '--pull=never',
      '--rm',
      '-d',
      '--network=none',
      '--read-only',
      '--security-opt=no-new-privileges',
      '--user=1000:1000',
      '--cap-drop=ALL',
      '--pids-limit=64',
      '--memory=128m',
      '--memory-swap=128m',
      '--cpus=.4',
      '--tmpfs',
      '/tmp:rw,nosuid,nodev,noexec,size=32m,mode=1777',
      '--label',
      'ninoid.probe=computer-network',
      ...egressArgs(p),
      '--entrypoint',
      'sleep',
      image,
      '180',
    )
    assert.match(id, /^[a-f0-9]{64}$/)
    guests.push(id)
    assert.equal(await docker('inspect', '--format', '{{.HostConfig.NetworkMode}}', id), 'none')
    closers.push(await startEgress(id, p, live))
    return (...args: string[]) => docker('exec', id, ...args)
  }
  try {
    const a = await guest(permission(8 * 1024 * 1024, ['www.python.org']), () => active)
    const b = await guest(permission(8192, ['registry.npmjs.org']), () => true)
    const read = ['curl', '-q', '-fsS', '--max-time', '12', '-o', '/dev/null', '-w', '%{http_code}']
    const url = 'https://registry.npmjs.org/is-number/7.0.0'
    const connectProbe = `import socket,sys
for name in sys.argv[1:]:
 with socket.create_connection(('127.0.0.1',3128),timeout=4) as c:
  c.sendall(('CONNECT '+name+' HTTP/1.1\\r\\nHost: '+name+'\\r\\n\\r\\n').encode())
  print(c.makefile('rb').readline().split()[1].decode())`
    const probe = ['python3', '-I', '-c', connectProbe]
    const blocked = [
      '127.0.0.1:443',
      '169.254.169.254:443',
      '10.0.0.1:443',
      '[::1]:443',
      'metadata.google.internal:443',
      'example.org:22',
    ]
    for (const exec of [a, b]) {
      assert.deepEqual(
        (await exec(...probe, ...blocked)).split('\n'),
        blocked.map(() => '403'),
      )
      assert.equal(
        await exec(
          'python3',
          '-I',
          '-c',
          'import socket;print([n for i,n in socket.if_nameindex()])',
        ),
        "['lo']",
      )
    }
    assert.equal(await a(...probe, 'www.python.org:443'), '403')
    assert.equal(await b(...probe, 'registry.npmjs.org:443'), '403')
    assert.equal(await a(...read, url), '200')
    assert.equal(await b(...probe, 'www.python.org:443'), '200')
    await assert.rejects(a(...read, '--noproxy', '*', url))
    await assert.rejects(b(...read, 'https://www.python.org/'))
    assert.equal(await b(...probe, 'www.python.org:443'), '429')
    const times = await Promise.all(
      Array.from({ length: 6 }, async () => {
        const start = performance.now()
        assert.equal(await a(...read, url), '200')
        return Math.round(performance.now() - start)
      }),
    )
    // Hold a fully verified TLS stream open while revoking the first
    // machine. This also catches relays which only re-check on new sessions.
    const tls = spawn(
      'docker',
      [
        'exec',
        '-i',
        guests[0]!,
        'python3',
        '-I',
        '-c',
        `import http.client,sys
p=http.client.HTTPSConnection('127.0.0.1',3128,timeout=8)
p.set_tunnel('registry.npmjs.org',443)
p.connect()
print('connected',flush=True)
sys.stdin.readline()
try:
 p.request('HEAD','/is-number/7.0.0')
 p.getresponse()
except (OSError,http.client.HTTPException):
 sys.exit(0)
sys.exit(1)`,
      ],
      { timeout: 16000 },
    )
    const closed = once(tls, 'exit')
    const opened = once(tls.stdout, 'data').then(([out]) => String(out).trim())
    assert.equal(await Promise.race([opened, closed.then(() => 'failed')]), 'connected')
    const start = performance.now()
    active = false
    await delay(1100)
    tls.stdin.end('\n')
    assert.equal((await closed)[0], 0)
    const revokeCheckMs = Math.round(performance.now() - start)
    await assert.rejects(a(...read, url))
    assert.equal(await b(...probe, 'www.python.org:443'), '429')
    return {
      parallelMs: times,
      revokeCheckMs,
      blockedPerGuest: blocked.length,
      quotaIsolated: true,
      revoked: true,
    }
  } finally {
    for (const stop of closers) stop()
    await Promise.all(guests.map((id) => docker('rm', '-f', id)))
  }
}
