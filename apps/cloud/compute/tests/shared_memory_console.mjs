// Disposable shared-x test, using the isolated north test project only.
// Start with shared_memory.py --console, then pass the same home here.
// For a tunnel, copy only the test markers, cluster, cert.pem, north.token
// and memory-case.json. Set address to the local loopback endpoint.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { consoleFixture } from './console_fixture.mjs'
const { launch, read, origin } = consoleFixture('shared-x')
const { computer, version } = JSON.parse(read('memory-case.json'))
assert.match(computer, /^lab-[a-f0-9]{10}$/)
const browser = await launch()
const issues = []
const widths = [1320, 390, 320]
const button = (el, name) => el.getByRole('button', { name, exact: true })
const row = (page) =>
  page.locator('article').filter({ has: page.getByText(computer, { exact: true }) })
const fit = async (page) => {
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert(await page.locator('#editor').evaluate((el) => el.scrollWidth <= el.clientWidth))
}
async function open(width) {
  const zh = width !== 390
  const page = await browser.newPage({
    viewport: { width, height: 854 },
    isMobile: width < 600,
    locale: zh ? 'zh-CN' : 'en-US',
  })
  page.setDefaultTimeout(11000)
  page.on('pageerror', () => issues.push('browser error'))
  page.on('request', (req) => {
    if (new URL(req.url()).origin !== origin) issues.push('origin')
  })
  await page.goto(origin)
  await page.locator('#credential').fill(read('north.token'))
  await page.locator('#credential').press('Enter')
  await page.locator('#workspace').waitFor()
  await button(page, zh ? '云电脑' : 'Computers').click()
  const nav = page.locator('#nav')
  assert(await nav.evaluate((el) => el.scrollWidth <= el.clientWidth))
  const date = page.locator('#metrics .expiryDate')
  assert(
    await date.evaluate((el) => {
      const range = document.createRange()
      range.selectNodeContents(el)
      return range.getClientRects().length === 1 && el.scrollWidth <= el.clientWidth
    }),
  )
  const card = row(page)
  const message = zh ? '内存不足' : 'ran out of memory'
  await card.getByText(zh ? '失败' : 'Failed', { exact: true }).waitFor()
  await card.getByText(message).waitFor()
  assert.equal(await card.getByText('guest_oom').count(), 0)
  await button(card, zh ? '详情' : 'Details').click()
  await page.getByRole('dialog').getByText(message).first().waitFor()
  await page.keyboard.press('Escape')
  if (process.env.NINOID_TEST_SCREENSHOTS)
    await page.screenshot({
      path: join(process.env.NINOID_TEST_SCREENSHOTS, 'memory-recovery-' + width + '.png'),
      fullPage: true,
    })
  await button(card, zh ? '恢复上次保存的内容' : 'Recover saved work').click()
  await page.locator('#editor').waitFor()
  assert.match(await page.locator('#help').textContent(), zh ? /无法恢复/ : /cannot be recovered/)
  await fit(page)
  return page
}
async function submit(page, op, expect) {
  const [response] = await Promise.all([
    page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.request().postDataJSON().op === op,
    ),
    page.locator('#submit').click(),
  ])
  assert.equal(response.status(), expect)
  const q = response.request().postDataJSON()
  assert.equal(q.computer, computer)
  if (op === 'session.discard') {
    assert.equal(q.confirm, computer)
    assert.deepEqual(q.ifMatch, version)
  }
  return response.json()
}
try {
  const [latest, other, mobile] = await Promise.all(widths.map(open))
  await mobile.locator('#close').click()
  const ack = await submit(latest, 'session.discard', 200)
  assert.equal(ack.id, version.id)
  await latest.locator('#refresh').click()
  await button(row(latest), '人工接管').click()
  const held = await submit(latest, 'computer.hold', 200)
  assert.equal(held.generation, version.generation + 1)
  assert(held.owner_mode)
  const stale = await submit(other, 'session.discard', 409)
  assert.equal(stale.error, 'stale_target')
  await other
    .locator('#editError')
    .filter({ hasText: /workload changed/i })
    .waitFor()
  await latest.locator('#refresh').click()
  await button(row(latest), '交还').click()
  const released = await submit(latest, 'computer.release', 200)
  assert.equal(released.generation, held.generation)
  assert(!released.owner_mode)
  assert.deepEqual(issues, [])
  console.log(
    JSON.stringify({
      test: 'shared-memory-console',
      widths,
      live: true,
      localized: true,
      guardedRecovery: true,
      olderWindowRefused: true,
      secondSessionIntact: true,
      expiryOneLine: true,
      navVisible: true,
      noOverflow: true,
      sameOrigin: true,
    }),
  )
} finally {
  await browser.close()
}
