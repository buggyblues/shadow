// Real cold and reused TLS calls with the same scoped controller profile.
// Supply an isolated test project with exactly one ready computer.
import assert from 'node:assert/strict'
import { Agent, request } from 'node:https'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

assert.equal(process.env.NINOID_TEST_DISPOSABLE, '1')
const home = process.env.NINOID_CLOUD_HOME
const profile = process.env.NINOID_SDK_CASE
assert.match(profile, /^studplan-[a-f0-9]{10}$/)
const read = (name) => readFileSync(join(home, name), 'utf8').trim()
const address = read('address')
assert.match(address, /^127\.0\.0\.1:\d+$/)
const ca = read('cert.pem')
const credential = read(profile + '.token')
const query = { context: 'bench', tool: 'system.info' }
const agent = () => new Agent({ keepAlive: true, maxSockets: 2, maxFreeSockets: 2 })
const now = () => performance.now()
const round = (n) => Math.round(n * 10) / 10
function call(client, timing, op, fields = {}) {
  return new Promise((resolve, reject) => {
    const start = now()
    const phase = { op }
    timing.push(phase)
    const req = request(
      new URL('/api/compute/v1/request', 'https://' + address),
      {
        ca,
        agent: client,
        method: 'POST',
        signal: AbortSignal.timeout(15000),
        headers: { authorization: 'Bearer ' + credential, 'content-type': 'application/json' },
      },
      (res) => {
        phase.headerMs = round(now() - start)
        phase.reused = req.reusedSocket
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (part) => {
          body += part
        })
        res.on('error', reject)
        res.on('end', () => {
          phase.bytes = Buffer.byteLength(body)
          phase.totalMs = round(now() - start)
          if (res.statusCode !== 200) return reject(Error(op + ' ' + res.statusCode))
          resolve(JSON.parse(body))
        })
      },
    )
    req.on('socket', (socket) => {
      if (!socket.connecting) return
      socket.once('secureConnect', () => {
        phase.tlsMs = round(now() - start)
      })
    })
    req.on('error', reject)
    req.end(JSON.stringify({ op, ...fields }))
  })
}
const records = []
async function measure(mode, client) {
  const steps = []
  const start = now()
  const rpc = (op, arg) => call(client, steps, op, arg)
  if (mode === 'separate') {
    const who = await rpc('whoami')
    assert.equal(who.project, profile)
    const [computers, bindings] = await Promise.all([
      rpc('computer.list', { after: 0 }),
      rpc('computer.bindings', { after: 0 }),
    ])
    assert.equal(computers.items.length, 1)
    assert.equal(bindings.items.length, 0)
    const picked = await rpc('computer.select', query)
    assert.equal(picked.computer, 'bench')
  } else if (mode === 'whoami') {
    assert.equal((await rpc('whoami')).project, profile)
  } else {
    const row = await rpc('computer.picker', query)
    assert.equal(row.project, profile)
    assert.equal(row.tenant, 'local')
    assert.equal(row.access, null)
    assert.equal(row.targets.length, 1)
    assert.equal(row.recommended, 'bench')
  }
  records.push({ mode, elapsedMs: round(now() - start), steps })
}
const shared = agent()
const baseline = process.argv.includes('--baseline')
try {
  const modes = baseline ? ['separate', 'whoami'] : ['separate', 'combined', 'reused']
  for (let n = 0; n < 12; n++) {
    for (const id of modes.slice(n % modes.length).concat(modes.slice(0, n % modes.length))) {
      const client = id === 'reused' || id === 'whoami' ? shared : agent()
      try {
        await measure(id, client)
      } finally {
        if (client !== shared) client.destroy()
      }
    }
  }
  const summary = {}
  for (const mode of modes) {
    const times = records
      .filter((x) => x.mode === mode)
      .map((x) => x.elapsedMs)
      .sort((a, b) => a - b)
    summary[mode] = { p50Ms: round((times[5] + times[6]) / 2), p95Ms: times[11] }
  }
  console.log(
    JSON.stringify({ samplesPerMode: 12, summary, records, licensedProject: true, selected: true }),
  )
} finally {
  shared.destroy()
}
