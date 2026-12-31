import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { launch, read, origin, rpc, admin } from './handoff_fixture.mjs'
const computer = 'console-' + randomBytes(6).toString('hex')
let id
const widths = [1320, 390, 320]
async function ready(node) {
  for (let i = 0; i < 100; i++) {
    const { items } = await admin('fleet.list')
    if (items.length > 1) throw Error('Test cluster is in use')
    const [row] = items
    if (row?.online && row.node === node && row.id === id) return row
    await new Promise((resolve) => setTimeout(resolve, 140))
  }
  throw Error('No live workload at ' + node)
}
const before = await admin('cluster.status')
assert.equal(before.name, 'handoff-lab')
assert.equal(before.computers, 0)
assert.equal(before.nodes, 2)
assert(!before.paused)
const initial = (await admin('node.list')).items
assert.deepEqual(
  initial.map((x) => x.name),
  ['vm1', 'vm2'],
)
assert(initial.every((x) => x.online && !x.draining && !x.incoming))
const browser = await launch()
const errors = []
try {
  let source = 'vm1',
    dest = 'vm2'
  await admin('node.drain', { node: dest })
  id = (await rpc('demo', 'computer.create', { computer, runtime: 'runc', mem: 128, cpu: 250 })).id
  for (const width of widths) {
    const row = await ready(source)
    await admin('node.resume', { node: dest })
    await admin('node.drain', { node: source })
    const page = await browser.newPage({
      viewport: { width, height: 900 },
      isMobile: width < 600,
      locale: 'en-US',
    })
    page.setDefaultTimeout(11000)
    page.on('request', (r) => {
      if (new URL(r.url()).origin !== origin) errors.push('Unexpected cross-origin request')
    })
    page.on('pageerror', () => errors.push('page error'))
    const btn = (s, scope = page) => scope.getByRole('button', { name: s, exact: true })
    const dialog = page.getByRole('dialog')
    await page.goto(origin)
    await page.locator('#credential').fill(read('admin.token'))
    await page.locator('#credential').press('Enter')
    await btn('Fleet').click()
    await btn('Move').waitFor()
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await btn('Move').click()
    assert(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth))
    assert((await dialog.innerText()).includes('#' + id + ' · ' + source))
    await dialog.getByLabel('Destination node name').fill(dest)
    await dialog.getByLabel('Retype the instance ID').fill(String(id + 1))
    await btn('Save', dialog).click()
    await dialog.getByText('Enter the instance ID shown above.').waitFor()
    assert.equal((await ready(source)).generation, row.generation)
    await dialog.getByLabel('Retype the instance ID').fill(String(id))
    await btn('Save', dialog).click()
    await dialog.waitFor({ state: 'hidden' })
    assert.equal((await ready(dest)).generation, row.generation + 1)
    await btn('Refresh').click()
    await page.locator('#panel article').first().getByText(dest, { exact: true }).waitFor()
    await page.close()
    ;[source, dest] = [dest, source]
  }
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
  for (const node of ['vm1', 'vm2']) await admin('node.resume', { node })
  if (id) {
    await rpc('demo', 'computer.delete', { computer, confirm: computer })
    for (let i = 0; i < 100 && (await admin('fleet.list')).items.length; i++)
      await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal((await admin('fleet.list')).items.length, 0)
  }
}
console.log(
  JSON.stringify({
    test: 'handoff-console',
    widths,
    moveThroughReady: true,
    wrongIdDenied: true,
    noOverflow: true,
    sameOrigin: true,
  }),
)
