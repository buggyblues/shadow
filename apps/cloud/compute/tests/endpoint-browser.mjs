import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
const workspace =
  process.env.PLAYWRIGHT_ROOT || fileURLToPath(new URL('../../../web/', import.meta.url))
const { chromium } = createRequire(join(workspace, 'package.json'))('@playwright/test')
const port = Number(process.argv[2])
const pin = process.argv[3]
assert.equal(process.env.NINOID_TEST_DISPOSABLE, '1')
assert(Number.isInteger(port) && port > 1024 && port <= 65535 && /^[a-zA-Z0-9+/]{43}=$/.test(pin))
const domains = ['app', 'read', 'static', 'bot'].map((s) => s + '.localhost')
const browser = await chromium.launch({
  headless: true,
  args: ['--ignore-certificate-errors-spki-list=' + pin],
})
try {
  const context = await browser.newContext()
  const page = await context.newPage()
  const recorded = []
  page.on('request', (r) => {
    const u = new URL(r.url())
    recorded.push([u.hostname, u.pathname, r.method()])
    assert(domains.includes(u.hostname) && u.protocol === 'https:' && Number(u.port) === port)
  })
  const base = (id) => 'https://' + domains[id] + ':' + port
  const head = await page.goto(base(0) + '/')
  assert.equal(head.status(), 200)
  assert.equal(await page.getByRole('heading').innerText(), 'Linux test v1')
  await page.waitForFunction(() => document.querySelector('output')?.textContent === 'v1 /version')
  assert(!head.headers()['set-cookie'])
  assert(!head.headers().location)
  assert(head.headers()['content-security-policy'].includes("frame-ancestors 'none'"))
  const echoed = await page.evaluate(async () => {
    const r = await fetch('/echo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ready: true }),
    })
    return await r.json()
  })
  assert.deepEqual(echoed, { ready: true })
  const crossOriginBlocked = await page.evaluate(async (url) => {
    try {
      await fetch(url)
      return false
    } catch {
      return true
    }
  }, base(2) + '/')
  assert.equal(crossOriginBlocked, true)
  await page.goto(base(1) + '/')
  const readOnly = await page.evaluate(
    async () => (await fetch('/echo', { method: 'POST', body: 'read only' })).status,
  )
  assert.equal(readOnly, 405)
  await page.goto(base(2) + '/')
  assert.equal(await page.getByRole('heading').innerText(), 'published')
  const rejected = await page.goto(base(3) + '/events')
  assert.equal(rejected.status(), 405)
  assert.equal((await context.cookies()).length, 0)
  console.log(
    JSON.stringify({
      pinnedTls: true,
      realBrowser: true,
      loopbackOnly: true,
      dynamicRendered: true,
      staticRendered: true,
      scriptRead: true,
      applicationPost: true,
      crossOriginBlocked,
      noCookies: true,
      readOnlyEnforced: true,
      noBotGet: true,
      observedRequests: recorded.length,
    }),
  )
} finally {
  await browser.close()
}
