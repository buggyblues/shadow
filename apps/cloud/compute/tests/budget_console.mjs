import assert from 'node:assert/strict'
import { launch, read, origin, rpc, admin } from './handoff_fixture.mjs'

const tenant = { tenant: 'local' }
const project = { ...tenant, project: 'demo' }
const before = await admin('cluster.status')
assert.equal(before.name, 'handoff-lab')
assert.equal(before.nodes, 2)
assert.equal(before.computers, 0)
assert.equal(before.offer.rates, null)
for (const scope of [tenant, project])
  assert.equal((await admin('budget.get', scope)).limitMicros, null)
const browser = await launch()
const button = (el, name) => el.getByRole('button', { name, exact: true })
const issues = []
async function login(role, width) {
  const page = await browser.newPage({
    viewport: { width, height: 863 },
    isMobile: width < 600,
    locale: 'en-US',
  })
  page.setDefaultTimeout(16000)
  page.on('pageerror', () => issues.push('browser error'))
  page.on('request', (req) => {
    if (new URL(req.url()).origin !== origin) issues.push('cross-origin')
  })
  await page.goto(origin)
  await page.locator('#credential').fill(read(role + '.token'))
  await page.locator('#credential').press('Enter')
  await page.locator('#workspace').waitFor()
  return page
}
const fit = async (page) => {
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert(await page.getByRole('dialog').evaluate((el) => el.scrollWidth <= el.clientWidth))
}
const widths = [1320, 390, 320]
let changed, created
const computer = 'cap-' + crypto.randomUUID()
try {
  changed = await admin('cluster.offer', {
    ...before.offer,
    rates: { currency: 'CNY', vcpu: 10000000, memoryGib: 5000000, storageGib: 1000000 },
  })
  const desktop = await login('admin', 1320),
    d = desktop.getByRole('dialog')
  await button(desktop, 'Tenants').click()
  await button(desktop, 'Budget').first().click()
  await d.waitFor()
  await fit(desktop)
  const v = (await admin('budget.get', tenant)).version
  await admin('budget.set', {
    ...tenant,
    version: v,
    limitMicros: 9007199254740991,
    currency: 'CNY',
  })
  await d.locator('input[name=ceiling]').fill('100')
  await button(d, 'Save').click()
  await d.getByText(/version changed/i).waitFor()
  await button(d, 'Cancel').click()
  await button(desktop, 'Budget').first().click()
  const value = d.locator('input[name=ceiling]')
  await value.waitFor()
  assert.equal(await value.inputValue(), '9007199254.740991')
  await value.fill('9007199254.740992')
  await button(d, 'Save').click()
  await d.getByText(/smaller value/).waitFor()
  await button(d, 'Remove ceiling').click()
  await d.getByLabel('Confirm name').fill('wrong')
  await button(d, 'Save').click()
  await d.getByText(/exact name/).waitFor()
  await d.getByLabel('Confirm name').fill('local')
  await button(d, 'Save').click()
  await d.waitFor({ state: 'hidden' })
  assert.equal((await admin('budget.get', tenant)).limitMicros, null)
  await desktop.close()
  const mobile = await login('admin', 390),
    form = mobile.getByRole('dialog')
  await button(mobile, 'Projects').click()
  const row = mobile
    .locator('#panel article')
    .filter({ has: mobile.getByText('demo', { exact: true }) })
  await button(row, 'Budget').click()
  await form.waitFor()
  await fit(mobile)
  const baseline = (await admin('budget.get', project)).committedMicros
  const bound = baseline + 15000001
  await form.locator('input[name=ceiling]').fill((bound / 1e6).toFixed(6))
  await button(form, 'Save').click()
  await form.waitFor({ state: 'hidden' })
  assert.equal((await admin('budget.get', project)).limitMicros, bound)
  await mobile.close()
  const viewer = await login('demo', 320)
  await button(viewer, 'Computers').click()
  await button(viewer, 'Budget').click()
  const details = viewer.getByRole('dialog')
  await details.waitFor()
  await fit(viewer)
  assert((await details.innerText()).includes('CNY 15.000001'))
  assert.equal(await details.locator('input').count(), 0)
  assert.equal(await button(details, 'Remove ceiling').count(), 0)
  assert.equal(await button(details, 'Save').count(), 0)
  assert.equal((await rpc('demo', 'budget.get')).limitMicros, bound)
  await button(details, 'Close').click()
  created = await rpc('demo', 'computer.create', { computer, runtime: 'runc', cpu: 100, mem: 128 })
  await button(viewer, 'Refresh').click()
  await viewer.getByText(computer, { exact: true }).first().waitFor()
  await button(viewer, 'Budget').click()
  await details.waitFor()
  await fit(viewer)
  assert((await details.innerText()).includes('CNY 13.375001'))
  await viewer.close()
  assert.deepEqual(issues, [])
} finally {
  await browser.close()
  if (created) {
    await rpc('demo', 'computer.delete', { computer, confirm: computer })
    for (let i = 0; i < 70 && (await admin('fleet.list')).items.length; i++)
      await new Promise((r) => setTimeout(r, 140))
    assert.equal((await admin('fleet.list')).items.length, 0)
  }
  for (const scope of [project, tenant]) {
    const { version, limitMicros } = await admin('budget.get', scope)
    if (limitMicros !== null)
      await admin('budget.clear', { ...scope, version, confirm: scope.project || scope.tenant })
  }
  if (changed) await admin('cluster.offer', { ...before.offer, version: changed.version })
}
console.log(
  JSON.stringify({
    test: 'budget-console',
    widths,
    exactAmount: true,
    staleEditRejected: true,
    typedConfirmation: true,
    readOnlyProject: true,
    emptyProject: true,
    existingComputer: true,
    noOverflow: true,
    sameOrigin: true,
  }),
)
