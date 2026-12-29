import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { request } from 'node:https'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { X509Certificate, createHash } from 'node:crypto'
const workspace =
  process.env.PLAYWRIGHT_ROOT || fileURLToPath(new URL('../../../web/', import.meta.url))
const { chromium } = createRequire(join(workspace, 'package.json'))('@playwright/test')
const home = process.env.NINOID_CLOUD_HOME
assert.equal(process.env.NINOID_TEST_DISPOSABLE, '1')
const read = (p) => readFileSync(join(home, p), 'utf8').trim()
const address = read('address')
assert.match(address, /^127\.0\.0\.1:\d+$/)
const origin = 'https://' + address
const key = new X509Certificate(read('cert.pem')).publicKey.export({ type: 'spki', format: 'der' })
const pin = createHash('sha256').update(key).digest('base64')

const instance = read('instance')
assert.ok(instance)
assert.equal(instance, read('test-only'))
const launch = () =>
  chromium.launch({
    headless: true,
    args: ['--ignore-certificate-errors-spki-list=' + pin],
  })
async function rpc(profile, op, fields = {}, accepted = [200]) {
  const data = JSON.stringify({ op, ...fields })
  return new Promise((resolve, reject) => {
    const req = request(
      origin + '/api/compute/v1/request',
      {
        method: 'POST',
        ca: read('cert.pem'),
        rejectUnauthorized: true,
        headers: {
          authorization: 'Bearer ' + read(profile + '.token'),
          'content-type': 'application/json',
        },
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          try {
            const out = JSON.parse(Buffer.concat(chunks).toString())
            if (!accepted.includes(res.statusCode))
              reject(new Error(op + ' ' + res.statusCode + ' ' + out.error))
            else resolve(out)
          } catch (e) {
            reject(e)
          }
        })
      },
    )
    req.setTimeout(10000, () => req.destroy(new Error(op + ' timeout')))
    req.on('error', reject)
    req.end(data)
  })
}
const admin = (op, fields) => rpc('admin', op, fields)

// Some suites also require a particular cluster topology. All require a
// disposable lab marker and a pinned loopback server.
export function consoleFixture(cluster) {
  if (cluster !== undefined) assert.equal(read('cluster'), cluster)
  return { launch, read, address, origin, rpc, admin }
}
