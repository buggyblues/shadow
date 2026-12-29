// Opt in through apps/cloud/testing/local-recovery.mjs with
// NINOID_LOCAL_BROWSER=1. Exercise the same ticketed RFB stream as noVNC.
import assert from 'node:assert/strict'
import { on, once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'

async function desktop(ws) {
  const signal = AbortSignal.timeout(60000)
  const messages = on(ws, 'message', { signal, close: ['close'] })
  let bytes = Buffer.alloc(0)
  async function read(size) {
    while (bytes.length < size) {
      const event = await messages.next()
      assert.ok(!event.done, 'Desktop closed before the browser rendered')
      bytes = Buffer.concat([bytes, event.value[0]])
    }
    const data = bytes.subarray(0, size)
    bytes = bytes.subarray(size)
    return data
  }
  await once(ws, 'open', { signal })
  const version = await read(12)
  assert.equal(version.toString(), 'RFB 003.008\n')
  ws.send(version)
  const choices = await read((await read(1))[0])
  assert.ok(choices.includes(1))
  ws.send(Buffer.of(1))
  assert.equal((await read(4)).readUInt32BE(), 0)
  ws.send(Buffer.of(1))
  const header = await read(24)
  assert.equal(header.readUInt16BE(), 1280)
  assert.equal(header.readUInt16BE(2), 800)
  const length = header.readUInt32BE(20)
  assert.ok(length < 4096)
  await read(length)
  // True colour, little-endian RGBX with an uncompressed centre rectangle.
  ws.send(Buffer.from([0, 0, 0, 0, 32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0]))
  ws.send(Buffer.from([2, 0, 0, 1, 0, 0, 0, 0]))
  async function rectangleCount() {
    // x11vnc may send an unsolicited bell or clipboard notification before
    // the next framebuffer update. Discard these without exposing their data.
    for (;;) {
      const type = (await read(1))[0]
      if (type === 0) return (await read(3)).readUInt16BE(1)
      if (type === 2) continue
      assert.equal(type, 3)
      const size = (await read(7)).readUInt32BE(3)
      assert.ok(size <= 1024 * 1024)
      await read(size)
    }
  }
  return {
    async waitForColour(rgb) {
      const deadline = Date.now() + 30000
      do {
        ws.send(Buffer.from([3, 0, 2, 48, 1, 84, 0, 160, 0, 120]))
        let matched = 0
        const count = await rectangleCount()
        for (let i = 0; i < count; i++) {
          const rect = await read(12)
          assert.equal(rect.readInt32BE(8), 0)
          const size = rect.readUInt16BE(4) * rect.readUInt16BE(6) * 4
          assert.ok(size <= 1280 * 800 * 4)
          const data = await read(size)
          for (let k = 0; k < data.length; k += 4) {
            if ((data.readUInt32LE(k) & 0xffffff) === rgb) matched++
          }
        }
        if (matched > 10000) return
        await delay(400)
      } while (Date.now() < deadline)
      throw Error('Browser page unavailable on the remote desktop')
    },
    click() {
      // (640, 400) is inside the verified page, away from browser chrome.
      for (const buttons of [1, 0]) ws.send(Buffer.from([5, buttons, 2, 128, 1, 144]))
    },
  }
}

// This check executes inside the disposable guest. Never export process
// command lines, the Chromium profile, cookies, or a debugging port.
const checkBrowser = String.raw`
import json
import resource
from pathlib import Path
assert resource.getrlimit(resource.RLIMIT_CORE) == (0, 0)
assert [p.name for p in Path('/sys/class/net').iterdir()] == ['lo']
ports = {int(line.split()[1].split(':')[1], 16)
         for family in ('tcp', 'tcp6')
         for line in Path('/proc/net', family).read_text().splitlines()[1:]
         if line.split()[3] == '0A'}
assert ports == {5900, 8080}, ports
def status(p):
    return dict(s.split(':\t', 1) for s in p.read_text().splitlines() if ':\t' in s)
base = int(status(Path('/proc/self/status'))['Seccomp_filters'])
assert base >= 1
content = 0
for proc in Path('/proc').glob('[0-9]*'):
    try:
        data = status(proc / 'status')
        if not data['Name'].startswith(('chrome', 'chromium')):
            continue
        if b'--type=renderer' not in (proc / 'cmdline').read_bytes().replace(b'\0', b' ').split():
            continue
        assert data['NoNewPrivs'] == '1' and int(data['CapEff'], 16) == 0
        assert data['Seccomp'] == '2' and int(data['Seccomp_filters']) > base
        content += 1
    except FileNotFoundError:
        continue
assert content, 'Missing sandboxed browser content process'
group = Path('/sys/fs/cgroup')
assert int((group / 'pids.max').read_text()) == 256
assert (group / 'pids.events').read_text().strip() == 'max 0'
print(json.dumps({'sandboxed':content,'tasks':int((group / 'pids.current').read_text())}))
`

export async function verifyBrowser({ owner, id, connection, disk, docker, cid, reopen = false }) {
  const file = Buffer.from(`<!doctype html><meta charset="utf-8"><body>
    <script>
    document.body.style.background = location.protocol === 'file:' ? '#15d9aa' : '#bc49ea'
    document.onclick = () => { location.href = 'http://127.0.0.1:8080/browser.html' }
    </script>`)
  if (reopen) assert.deepEqual(await disk.read('browser.html'), file)
  else await disk.write('browser.html', file)
  docker([
    'exec',
    cid,
    'python3',
    '-c',
    "from pathlib import Path; assert not Path('/tmp/home/.browser').exists()",
  ])
  const revision = await disk.sync()
  const screen = connection(await owner.createComputerAccess(id, { mode: 'desktop' }))
  let terminal
  try {
    const remote = await desktop(screen)
    terminal = connection(await owner.createComputerAccess(id, { mode: 'terminal' }))
    await once(terminal, 'open', { signal: AbortSignal.timeout(8000) })
    terminal.send(
      JSON.stringify({
        input:
          'python3 -m http.server 8080 --bind 127.0.0.1 >/tmp/site.log 2>&1 &\n' +
          (reopen ? 'chromium' : 'browser') +
          ' /work/browser.html\n',
      }),
    )
    await remote.waitForColour(0x15d9aa)
    const check = () => JSON.parse(docker(['exec', cid, 'python3', '-c', checkBrowser]))
    const local = check()
    remote.click()
    await remote.waitForColour(0xbc49ea)
    const app = check()
    assert.equal(await disk.sync(), revision, 'Browser state escaped into the workspace')
    console.log(
      'Chromium desktop, sandboxed content, offline HTML, click and loopback app passed',
      local,
      app,
    )
    return file
  } finally {
    screen.terminate()
    terminal?.terminate()
  }
}
