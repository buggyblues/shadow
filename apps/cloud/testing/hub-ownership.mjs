// Check the ownership record on the intended origin and all three negative
// controls. The public filename is deployment-specific, never part of a build.
import assert from 'node:assert/strict'
import { resolve4 } from 'node:dns/promises'
import { readFileSync } from 'node:fs'
import { get } from 'node:https'

const [name] = process.argv.slice(2)
assert.match(name ?? '', /^google[0-9a-f]{16}\.html$/)
const ca = process.env.NINOID_LOCAL_CA
const suffix = ca ? 'ninoid.test' : 'ninoid.com'
async function check(site, path, expected, method = 'GET') {
  const servername = site + '.' + suffix
  const address = ca ? '127.0.0.1' : (await resolve4(servername))[0]
  assert.ok(address)
  return new Promise((resolve, reject) => {
    const req = get(
      {
        method,
        hostname: address,
        servername,
        headers: { Host: servername + (ca ? ':18443' : '') },
        port: ca ? 18443 : 443,
        path,
        ca: ca ? readFileSync(ca) : undefined,
        timeout: 16000,
      },
      (res) => {
        const chunks = []
        res.on('error', reject)
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          try {
            assert.equal(res.statusCode, expected, site + ' returned ' + res.statusCode)
            const body = Buffer.concat(chunks).toString()
            const proof = 'google-site-verification: ' + name
            if (expected === 200) {
              assert.equal(body, method === 'HEAD' ? '' : proof)
              assert.equal(res.headers['content-length'], String(Buffer.byteLength(proof)))
              assert.equal(res.headers['cache-control'], 'no-store')
              assert.equal(res.headers['set-cookie'], undefined)
              assert.match(res.headers['content-security-policy'] ?? '', /default-src 'none'/)
            } else assert.doesNotMatch(body, /google-site-verification:/)
            resolve()
          } catch (error) {
            reject(error)
          }
        })
      },
    )
    req.on('timeout', () => req.destroy(new Error('Site verification check timed out')))
    req.on('error', reject)
  })
}
await Promise.all([
  check('hub', '/' + name, 200),
  check('hub', '/' + name, 200, 'HEAD'),
  check('hub', '/google' + (name[6] === '0' ? '1' : '0') + name.slice(7), 404),
  ...['api', 'studio', 'community'].map((site) => check(site, '/' + name, 404)),
  check('community', '/community/' + name, 404),
])
console.log('Hub only. No redirect, cookie or ownership response on other hosts.')
