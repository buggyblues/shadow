// Point this only at the disposable native test cluster with a ready demo
// computer named alpha. The CLI role and project never share page storage.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { consoleFixture } from './console_fixture.mjs'
import { readFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
const { launch, read, origin } = consoleFixture()
const browser = await launch()
const snapshots = process.env.NINOID_SCREENSHOTS
const errors = []
let blobImages = 0
const name = 'studio-' + randomBytes(3).toString('hex')
try {
  for (const width of [1320, 390]) {
    console.log('operator console', width)
    const mobile = width < 600
    const page = await browser.newPage({
      viewport: { width, height: mobile ? 844 : 900 },
      locale: 'en-US',
      isMobile: mobile,
      hasTouch: mobile,
    })
    page.setDefaultTimeout(25000)
    page.on('pageerror', (err) => errors.push(err.name))
    page.on('request', (r) => {
      const url = new URL(r.url())
      if (url.origin === origin && url.protocol === 'https:') return
      if (url.origin === origin && url.protocol === 'blob:' && r.resourceType() === 'image') {
        blobImages++
        return
      }
      errors.push('external request ' + url.protocol + ' ' + r.resourceType())
    })
    const btn = (s, scope = page) => scope.getByRole('button', { name: s, exact: true })
    const dialog = page.getByRole('dialog')
    const save = async (label) => {
      await page.locator('#panel article').first().waitFor()
      assert(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        label + ' horizontal overflow',
      )
      await page.evaluate(() => window.scrollTo(0, 0))
      if (snapshots) await page.screenshot({ path: join(snapshots, label + '-' + width + '.png') })
    }
    const submit = async (label) => {
      await btn(label, dialog).click()
      await dialog.waitFor({ state: 'hidden' })
      await page.locator('#notice').filter({ hasText: 'Request accepted' }).waitFor()
    }
    const login = async (profile) => {
      await page.locator('#credential').fill(read(profile + '.token'))
      await page.locator('#credential').press('Enter')
      await page.locator('#workspace').waitFor()
      assert.equal(await page.locator('#credential').inputValue(), '')
    }
    await page.goto(origin)
    await btn('Connect').click()
    assert(!(await page.locator('#credential').evaluate((e) => e.validity.valid)))
    await login('admin')
    await save('cluster')
    await btn('Drain').click()
    await btn('Cancel', dialog).click()
    assert(await btn('Drain').evaluate((el) => el === document.activeElement))
    await btn('Tenants').click()
    await page.getByText('local', { exact: true }).first().waitFor()
    if (!mobile) {
      await btn('New tenant').click()
      await btn('Save', dialog).click()
      assert(await dialog.isVisible())
      await dialog.getByLabel('Tenant', { exact: true }).fill(name)
      await dialog.getByLabel('Weight').fill('4')
      await dialog.getByLabel(/Reserved queue positions/).fill('17')
      await btn('Save', dialog).click()
      await dialog.getByText(/Reserved positions cannot exceed/).waitFor()
      await dialog.getByLabel(/Reserved queue positions/).fill('1')
      const toggle = dialog.getByRole('checkbox')
      await toggle.press('Space')
      assert(await toggle.isChecked())
      await toggle.press('Space')
      await submit('Save')
    }
    const row = page.locator('article').filter({ hasText: name })
    await row.waitFor()
    await btn('Edit', row).click()
    assert.equal(await dialog.getByLabel(/Reserved queue positions/).inputValue(), '1')
    await dialog.getByLabel('Weight').fill(mobile ? '2' : '3')
    await submit('Save')
    await row.getByText('Weight × ' + (mobile ? '2' : '3')).waitFor()
    await save('tenants')
    await btn('Batch policy').click()
    const documentField = dialog.getByLabel('Policy document · JSON')
    const current = JSON.parse(await documentField.inputValue())
    assert(!/(digest|password|credential|token)/.test(JSON.stringify(current)))
    const info = current.tenants.find((t) => t.tenant === name)
    info.weight = mobile ? 2 : 3
    await documentField.fill(JSON.stringify({ ...current, clusterId: 'other' }))
    await btn('Preview changes', dialog).click()
    await dialog.getByText('This policy belongs to another cluster.').waitFor()
    info.weight = mobile ? 5 : 6
    await documentField.fill(JSON.stringify(current))
    await btn('Preview changes', dialog).click()
    await dialog.getByText(mobile ? '2 → 5' : '3 → 6').waitFor()
    assert(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth))
    if (snapshots) await page.screenshot({ path: join(snapshots, 'policy-' + width + '.png') })
    await submit('Apply changes')
    await row.getByText('Weight × ' + info.weight).waitFor()
    await btn('Batch policy').click()
    await btn('Preview changes', dialog).click()
    await dialog.getByText('No changes to apply.').waitFor()
    assert.equal(await btn('Apply changes', dialog).count(), 0)
    await btn('Close', dialog).click()
    for (const label of ['Fleet', 'Projects', 'Usage', 'Audit']) {
      await btn(label).click()
      console.log(label, width)
      if (label === 'Usage') {
        await btn('Estimate cost').click()
        const price = dialog.getByLabel('Hourly price per node')
        await price.fill('-1')
        assert(!(await price.evaluate((input) => input.validity.valid)))
        await price.fill('0.25')
        const usage = page.waitForResponse(
          (r) =>
            r.request().method() === 'POST' && r.request().postDataJSON().hourlyPrice === '0.25',
        )
        await submit('Save')
        const result = await (await usage).json()
        assert.equal(result.allocatedCost, result.busyNodeCost)
        assert.equal(result.allocationBasis, 'reserved_mcpu')
        await page.getByText('Estimated share', { exact: true }).first().waitFor()
      }
      if (label === 'Fleet' || label === 'Usage') {
        const target = label === 'Fleet' ? 'fleet.list' : 'usage'
        const kind = label === 'Fleet' ? 'computer' : 'app'
        const changed = page.waitForResponse(
          (r) =>
            r.request().method() === 'POST' &&
            r.request().postDataJSON().op === target &&
            r.request().postDataJSON().kind === kind,
        )
        await page.getByLabel('Workload type').selectOption(kind)
        const filtered = await (await changed).json()
        assert(filtered.items.every((item) => item.kind === kind))
        if (label === 'Fleet') assert(filtered.items.length)
        await page.getByLabel('Workload type').selectOption('')
        await page.locator('#panel article').first().waitFor()
      }
      if (label === 'Projects') {
        const target = page
          .locator('article')
          .filter({ has: page.getByText('demo', { exact: true }) })
        await btn('Project limits', target).click()
        if (mobile) assert.equal(await dialog.getByLabel('Active limit').inputValue(), '1')
        await dialog.getByLabel('Active limit').fill(mobile ? '0' : '1')
        await submit('Save')
      }
      await save(label.toLowerCase())
    }
    await btn('Sign out').click()
    console.log('project console', width)
    await login('demo')
    await btn('Computers').click()
    await save('project')
    assert.equal(await btn('Tenants').count(), 0)
    assert.equal(await btn('Fleet').count(), 0)
    const owner = page.locator('article').filter({ hasText: 'alpha' }).first()
    await btn('Assets', owner).click()
    const fileName = name + '-' + width + '.bin'
    const data = Buffer.alloc(262155, 77)
    await dialog
      .locator('input[type=file]')
      .setInputFiles({ name: fileName, buffer: data, mimeType: 'application/octet-stream' })
    assert.equal(await dialog.getByLabel('Asset name').inputValue(), fileName)
    const watch = (op) =>
      page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' && response.request().postDataJSON().op === op,
      )
    const first = watch('asset.part')
    await btn('Upload', dialog).click()
    await first
    await btn('Stop transfer', dialog).click()
    await dialog.getByText(/Transfer stopped/).waitFor()
    const resume = watch('asset.begin')
    await submit('Upload')
    const manifest = await (await resume).json()
    assert(manifest.received >= 65536 && manifest.received < data.length)
    await btn('Assets', owner).click()
    const download = page.waitForEvent('download')
    const asset = (s) => dialog.locator('.assetRow').filter({ hasText: s })
    await btn('Download', asset(fileName)).click()
    const source = await download
    assert.equal(source.suggestedFilename(), fileName)
    assert.deepEqual(readFileSync(await source.path()), data)
    await btn('Delete', asset(fileName)).click()
    await submit('Confirm')
    const frameName = name + '-' + width + '.png'
    // Synthetic color chart. The browser and Guest both use real image codecs.
    const encoded = await page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 640
      canvas.height = 360
      const ctx = canvas.getContext('2d')
      const colors = [
        '#e6e6eb',
        '#edd070',
        '#95d9d3',
        '#78c794',
        '#c390db',
        '#cf6871',
        '#6575c4',
        '#252635',
      ]
      for (const [i, color] of colors.entries()) {
        ctx.fillStyle = color
        ctx.fillRect(80 * i, 0, 80, 264)
        ctx.fillStyle = 'hsl(0 0% ' + (i * 12 + 6) + '%)'
        ctx.fillRect(80 * i, 264, 80, 96)
      }
      return canvas.toDataURL('image/png').split(',')[1]
    })
    const frame = Buffer.from(encoded, 'base64')
    await btn('Assets', owner).click()
    await dialog
      .locator('input[type=file]')
      .setInputFiles({ name: frameName, buffer: frame, mimeType: 'image/png' })
    await submit('Upload')
    await btn('Assets', owner).click()
    await btn('Render preview', asset(frameName)).click()
    await submit('Confirm')
    await page.getByRole('heading', { name: /Reviews/ }).waitFor()
    await btn('Pending only').click()
    const candidate = page.locator('article').filter({ hasText: frameName })
    await candidate.getByText('Awaiting review').waitFor({ timeout: 15000 })
    await btn('Inspect', candidate).click()
    await dialog.locator('img').evaluate((img) => img.decode())
    assert(
      await dialog
        .locator('img')
        .evaluate((img) => img.naturalWidth === 256 && img.naturalHeight === 144),
    )
    assert(
      await btn('Approve', dialog).evaluate(
        (el) => el.getBoundingClientRect().bottom <= innerHeight,
      ),
    )
    assert(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth))
    if (snapshots) await page.screenshot({ path: join(snapshots, 'preview-' + width + '.png') })
    const downloading = page.waitForEvent('download')
    await btn('Download', dialog).click()
    const preview = await downloading
    assert.match(preview.suggestedFilename(), /^preview-\d+\.jpg$/)
    const checksum = createHash('sha256')
      .update(readFileSync(await preview.path()))
      .digest('hex')
    await dialog.getByText(checksum, { exact: true }).waitFor()
    await btn('Approve', dialog).click()
    await submit('Confirm')
    await btn('Show all').click()
    await candidate.getByText('Approved', { exact: true }).waitFor()
    await save('reviews')
    await btn('Inspect', candidate).click()
    await dialog.getByText(/^Project version \d+$/).waitFor()
    await btn('Delete', dialog).click()
    await submit('Confirm')
    await candidate.getByText('Deleted', { exact: true }).waitFor()
    await btn('Computers').click()
    await btn('Assets', owner).click()
    await btn('Delete', asset(frameName)).click()
    await submit('Confirm')
    await btn('Run tool', owner).click()
    const jobKey = await dialog.getByLabel('Idempotency key').inputValue()
    await dialog.getByLabel('Input · JSON').fill('[]')
    await btn('Save', dialog).click()
    await dialog.getByText('Enter a valid JSON object.').waitFor()
    await dialog.getByLabel('Input · JSON').fill('{}')
    await submit('Save')
    await page.getByRole('heading', { name: /Tasks/ }).waitFor()
    const details = btn('Details').last()
    await details.click()
    await dialog.getByText(jobKey, { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await page.locator('#locale').selectOption('zh-CN')
    await btn('云电脑').click()
    await save('chinese')
    assert.deepEqual(
      await page.evaluate(() => [localStorage.length, sessionStorage.length, document.cookie]),
      [0, 0, ''],
    )
    await page.reload()
    await page.locator('#auth').waitFor()
    assert.equal(await page.locator('#credential').inputValue(), '')
    await page.close()
  }
  assert.deepEqual(errors, [])
  assert(blobImages >= 4)
  console.log(
    JSON.stringify({
      admin: true,
      project: true,
      tenantEdit: true,
      guardedBatchPolicy: true,
      fleetInventory: true,
      usageFilter: true,
      projectLimits: true,
      estimatedShare: true,
      taskSubmit: true,
      assetInterruption: true,
      verifiedDownload: true,
      renderPreview: true,
      approvedVersion: true,
      deletedVersion: true,
      keyboard: true,
      noStorage: true,
      sameOriginOnly: true,
      blobImages,
      widths: [1320, 390],
    }),
  )
} finally {
  await browser.close()
}
