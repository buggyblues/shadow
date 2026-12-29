import assert from 'node:assert/strict'
import { join } from 'node:path'
import { consoleFixture } from './console_fixture.mjs'
import { randomBytes } from 'node:crypto'
const { launch, read, origin, address, rpc } = consoleFixture()
const browser = await launch()
const snapshots = process.env.NINOID_SCREENSHOTS
const errors = []

const stats = []
const measure = process.argv.includes('--measure-viewer')
const onlyDisk = process.argv.includes('--development-only')
const quota = process.argv.includes('--quota')
if (quota) assert(onlyDisk)
// Resources may already be absent during creation polling or cleanup.
const call = ({ op, ...fields }) => rpc('demo', op, fields, [200, 404])
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function ready(name, condition) {
  for (let i = 0; i < 35; i++) {
    const v = await call({ op: 'computer.get', computer: name })
    if (condition(v)) return v
    await delay(240)
  }
  throw Error('computer did not reach expected state')
}
async function run(width) {
  const pc = 'desk-' + randomBytes(3).toString('hex')
  const bot = 'notes-' + randomBytes(3).toString('hex')
  const app = 'garden-' + randomBytes(3).toString('hex')
  const mobile = width < 600
  const page = await browser.newPage({
    viewport: { width, height: mobile ? 844 : 900 },
    isMobile: mobile,
    hasTouch: mobile,
    locale: 'en-US',
  })
  const statsRow = { width }
  const btn = (label, scope = page) => scope.getByRole('button', { name: label, exact: true })
  const dlg = page.locator('#editor')
  const remote = page.locator('#remote')
  const row = (name) => page.locator('#panel article').filter({ hasText: name })
  const screen = async (label) => {
    assert(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      'overflow ' + label,
    )
    if (snapshots) await page.screenshot({ path: join(snapshots, label + '-' + width + '.png') })
  }
  const submit = async (label) => {
    await btn(label, dlg).click()
    await dlg.waitFor({ state: 'hidden' })
  }
  const see = async (loc) => {
    for (let i = 0; i < 8; i++) {
      if (await loc.isVisible()) return
      await btn('Refresh').click()
      try {
        await loc.waitFor({ timeout: 2100 })
        return
      } catch {}
    }
    throw Error('not visible ' + String(loc))
  }
  page.setDefaultTimeout(22000)
  page.on('pageerror', (e) => errors.push(e.name + ' ' + e.message.slice(0, 120)))
  page.on('request', (req) => {
    const url = new URL(req.url())
    if (url.origin !== origin && !['blob:', 'data:'].includes(url.protocol))
      errors.push('unexpected destination')
  })
  page.on('websocket', (ws) => {
    const url = new URL(ws.url())
    assert.equal(url.protocol, 'wss:')
    assert.equal(url.host, address)
    assert.equal(url.search, '')
    assert.equal(url.pathname, '/api/compute/v1/session')
  })
  try {
    console.log('opening', width)
    await page.goto(origin, { timeout: 45000 })
    await page.locator('#credential').fill(read('demo.token'))
    await page.locator('#credential').press('Enter')
    const items = (await call({ op: 'computer.options' })).items
    const development = items.some((x) => x.preset === 'development')
    const gallery = page.locator('.sceneGrid')
    const openPicker = async (label) => {
      await btn(label).or(gallery).first().waitFor()
      if (!(await gallery.isVisible())) await btn(label).click()
      await gallery.locator('.scene').first().waitFor()
      assert.deepEqual(
        await gallery
          .locator('.scene')
          .evaluateAll((cards) => cards.map((el) => el.dataset.preset)),
        ['terminal', development ? 'development' : 'desktop', 'site', 'bot', 'game', 'render'],
      )
      await page.waitForFunction(
        () =>
          Array.from(document.querySelectorAll('.computerFrame svg')).filter(
            (svg) => svg.getBBox().width > 100,
          ).length === 6,
      )
    }
    await page.locator('.hosting').waitFor()
    await screen('hosting')
    await btn('Manage computers').click()
    await openPicker('New computer')
    for (const id of ['mac', 'windows']) {
      await page.locator('.moreScenes [data-preset=' + id + ']').click()
      assert(await dlg.locator('.sceneRequirements').isVisible())
      assert(await dlg.locator('#submit').isHidden())
      await btn('Close', dlg).click()
    }
    if (onlyDisk) assert(development, 'development requires a dedicated test node')
    if (development) {
      await gallery.locator('[data-preset=development]').click()
      assert.equal(await dlg.locator('[name=storageMiB] option').count(), 1)
      assert((await dlg.locator('.setupNote').innerText()).includes('/workspace'))
      await screen('development')
      if (onlyDisk) {
        await dlg.locator('[name=computer]').fill(pc)
        await submit('Create and start')
        await see(btn('Take control', row(pc)))
        await btn('Take control', row(pc)).click()
        await submit('Confirm')
        await see(btn('Terminal', row(pc)))
        await btn('Terminal', row(pc)).click()
        await remote.getByText('Connected', { exact: true }).waitFor({ timeout: 45000 })
        await page.keyboard.type(
          'cd "$HOME" && dd if=/dev/zero of=alpha bs=1M count=8 2>/dev/null && echo true > plan && ninoid-schedule install check --every 1h plan && echo $((12491+234))',
        )
        await page.keyboard.press('Enter')
        await remote.locator('.xterm-rows').getByText('12725').first().waitFor()
        await btn('Disconnect', remote).click()
        await btn('Release', row(pc)).click()
        await submit('Confirm')
        await ready(pc, (s) => s.state === 'ready' && s.online && !s.owner_mode)
        await btn('Details', row(pc)).click()
        if (quota) {
          const disk = await ready(pc, (s) => s.homeUsage?.usedBytes >= 8 * 1024 * 1024)
          const { limitBytes, limitInodes } = disk.homeUsage
          assert(limitBytes > 0 && limitInodes > 0)
          const details = dlg.locator('.diskUsage')
          await details.filter({ hasText: 'Quota' }).waitFor()
          await dlg.getByRole('progressbar', { name: 'Disk used', exact: true }).waitFor()
          await dlg.getByRole('progressbar', { name: 'CPU usage', exact: true }).waitFor()
          await dlg.getByRole('progressbar', { name: 'Memory usage', exact: true }).waitFor()
          const inode = dlg.getByRole('progressbar', { name: 'Inodes used', exact: true })
          await inode.waitFor()
          assert.equal(await inode.evaluate((m) => m.max), limitInodes)
        } else {
          await dlg.locator('.diskUsage').filter({ hasText: 'No per-disk quota' }).waitFor()
        }
        await dlg.getByText('Disk used', { exact: true }).waitFor()
        await dlg
          .getByText(/Schedules · 1\/1/)
          .first()
          .waitFor()
        const shown = await dlg.innerText()
        assert(shown.includes('8.0 MiB') && !shown.includes('alpha'))
        assert(
          await dlg.evaluate((e) => e.scrollWidth <= e.clientWidth + 1),
          'disk details overflow',
        )
        await dlg.locator(quota ? '.detailGauges' : '.diskUsage').scrollIntoViewIfNeeded()
        await screen('disk-usage')
        stats.push({
          width,
          development: true,
          terminal: true,
          usage: true,
          schedule: true,
          ...(quota ? { quota: true, liveCounters: true } : {}),
        })
        return
      }
      await btn('Cancel', dlg).click()
      statsRow.development = true
    }
    for (const id of ['terminal', 'render', 'game', 'site', 'bot']) {
      await page.locator('.scene[data-preset=' + id + ']').click()
      if (id === 'render' && (await dlg.locator('.sceneRequirements').isVisible())) {
        await btn('Close', dlg).click()
        continue
      }
      await dlg.locator('.sceneGuide summary').click()
      assert(await dlg.locator('.sceneGuide pre').isVisible())
      assert(await dlg.evaluate((el) => el.scrollWidth <= el.clientWidth))
      await btn('Cancel', dlg).click()
    }
    statsRow.scenarios = true
    await btn('Customize').click()
    assert.equal(await dlg.locator('[name=mem]').inputValue(), '144')
    assert.equal(await dlg.locator('.osOption:disabled').count(), 2)
    const plans = items.find((x) => x.preset === 'custom').choices[0].plans
    assert(plans.length >= 2)
    assert.deepEqual(
      await dlg.locator('.planOption').evaluateAll((a) => a.map((b) => b.dataset.tier)),
      plans.map((p) => p.tier),
    )
    assert.equal(await dlg.locator('[name=storageMiB]').inputValue(), '16')
    assert.equal(await dlg.locator('.monthly').innerText(), 'Not priced')
    const highest = plans.at(-1)
    await dlg.locator('[data-tier=' + highest.tier + ']').click()
    assert.equal(await dlg.locator('[name=storageMiB]').inputValue(), String(highest.storageMiB))
    assert.equal(await dlg.locator('[name=mem]').inputValue(), String(highest.mem))
    if (highest.storageMiB !== 64) await dlg.locator('[name=storageMiB]').selectOption('64')
    await dlg.locator('[name=mem]').fill('144')
    assert(await dlg.locator('#submit').isDisabled())
    await dlg.locator('[name=storageMiB]').selectOption('32')
    await dlg.locator('#submit:enabled').waitFor()
    assert.equal(await dlg.locator('.planOption[aria-pressed=true]').count(), 0)
    assert(await dlg.evaluate((el) => el.scrollWidth <= el.clientWidth))
    assert(
      await dlg.locator('.monthly').evaluate((el) => {
        const r = el.getBoundingClientRect()
        return r.top > 0 && r.bottom < document.querySelector('#submit').getBoundingClientRect().top
      }),
    )
    assert(await dlg.locator('[name=cpu]').evaluate((el) => el.clientWidth > 110))
    statsRow.customQuote = true
    await btn('Cancel', dlg).click()
    await page.locator('#locale').selectOption('zh-CN')
    await openPicker('创建电脑')
    await btn('自定义配置').waitFor()
    await btn('使用 Linux 桌面').waitFor()
    if (snapshots)
      await page.screenshot({
        path: join(snapshots, 'catalog-zh-' + width + '.png'),
        fullPage: true,
      })
    await btn('自定义配置').click()
    await screen('setup-zh')
    await btn('取消', dlg).click()
    await page.locator('#locale').selectOption('en')
    await openPicker('New computer')
    if (snapshots)
      await page.screenshot({ path: join(snapshots, 'catalog-' + width + '.png'), fullPage: true })
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await btn('Open a Linux desktop').press('Enter')
    assert.equal(await dlg.locator('[name=cpu]').inputValue(), '750')
    assert.equal(await dlg.locator('[name=mem]').inputValue(), '384')
    assert.deepEqual(await dlg.locator('[name=runtime] option').allTextContents(), ['runc'])
    await screen('setup')
    await dlg.locator('[name=computer]').fill(pc)
    await submit('Create and start')
    await see(btn('Take control', row(pc)))
    assert.equal((await call({ op: 'computer.get', computer: pc })).preset, 'desktop')
    assert.equal((await call({ op: 'computer.get', computer: pc })).storage_mib, 16)
    statsRow.gallery = true
    if (!measure) {
      await btn('Session task').click()
      const context = 'thread-' + pc
      await dlg.locator('[name=context]').fill(context)
      await dlg.locator('[name=computer]').selectOption(pc)
      await dlg.locator('.selectedComputer strong').filter({ hasText: pc }).waitFor()
      await screen('routing')
      await submit('Dispatch task')
      await see(row(context).getByText('Succeeded', { exact: true }))
      await btn('Session task').click()
      await dlg.locator('.bindingRow button').filter({ hasText: context }).click()
      await dlg
        .locator('.selectedComputer strong')
        .filter({ hasText: 'Bound to this session' })
        .waitFor()
      await dlg
        .locator('.bindingRow')
        .filter({ hasText: context })
        .getByRole('button', { name: 'Unbind' })
        .click()
      await submit('Confirm')
      assert(!(await call({ op: 'computer.bindings' })).items.some((r) => r.context === context))
      statsRow.agentSelection = true
      await btn('Computers').click()
      await btn('Details', row(pc)).click()
      await dlg.getByText(/Sampled/).waitFor()
      assert.equal(await dlg.locator('.measure progress').count(), 3)
      assert(await dlg.evaluate((el) => el.scrollWidth <= el.clientWidth))
      await screen('computer-details')
      await dlg.locator('.connectionHelp summary').click()
      assert(
        (await dlg.locator('.connectionHelp pre').first().innerText()).includes('terminal ' + pc),
      )
      assert((await dlg.locator('.connectionHelp .sshCommand').innerText()).includes('ssh ' + pc))
      statsRow.sshGuide = true
      assert(!(await dlg.innerText()).includes(read('demo.token')))
      statsRow.liveDetails = true
      await btn('Take control in terminal', dlg).click()
      await submit('Confirm')
    } else {
      await btn('Take control', row(pc)).click()
      await submit('Confirm')
      await see(btn('Terminal', row(pc)))
      await btn('Terminal', row(pc)).click()
    }
    console.log('terminal', width)
    await remote.getByText('Connected', { exact: true }).waitFor({ timeout: 42000 })
    await page.keyboard.type(
      "echo '<h1>Winter</h1>' > index.html; echo reserved > private.txt; echo note > sketch.txt; echo $((12345+521))",
    )
    await page.keyboard.press('Enter')
    await remote.locator('.xterm-rows').getByText('12866').first().waitFor()
    await screen('terminal')
    assert(
      await page.locator('#display').evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      'terminal horizontal overflow',
    )
    statsRow.terminalFit = true
    await btn('Save workspace', remote).click()
    await remote.getByText(/Saved ·/).waitFor()
    await btn('Disconnect', remote).click()
    await delay(700)
    console.log('desktop', width)
    const start = Date.now()
    await btn('Desktop', row(pc)).click()
    await remote.getByText('Connected', { exact: true }).waitFor({ timeout: 70000 })
    const drawn = () =>
      page.waitForFunction(
        () => {
          const c = document.querySelector('#display canvas')
          if (!c || c.width !== 1280 || c.height !== 800) return false
          const ctx = c.getContext('2d')
          if (!ctx) return false
          const pixels = ctx.getImageData(100, 100, 400, 200).data
          for (let i = 0; i < pixels.length; i += 4) if (pixels[i] > 160) return true
          return false
        },
        null,
        { timeout: 25000 },
      )
    await drawn()
    statsRow.desktopDrawnMs = Date.now() - start
    const assets = await page.evaluate(() =>
      performance
        .getEntriesByType('resource')
        .filter((e) => e.name.includes('/viewer/v1/@novnc/'))
        .map((e) => ({ start: e.startTime, end: e.responseEnd, bytes: e.encodedBodySize })),
    )
    assert(assets.length && assets.every((a) => a.bytes > 0))
    statsRow.desktopAssets = {
      requests: assets.length,
      bytes: assets.reduce((s, e) => s + e.bytes, 0),
      elapsedMs: Math.round(
        Math.max(...assets.map((e) => e.end)) - Math.min(...assets.map((e) => e.start)),
      ),
    }
    if (measure) {
      await btn('Disconnect', remote).click()
      await delay(900)
      const next = Date.now()
      await btn('Desktop', row(pc)).click()
      await remote.getByText('Connected', { exact: true }).waitFor({ timeout: 45000 })
      await drawn()
      statsRow.reconnectMs = Date.now() - next
      assert.equal(
        await page.evaluate(
          () =>
            performance
              .getEntriesByType('resource')
              .filter((e) => e.name.includes('/viewer/v1/@novnc/')).length,
        ),
        assets.length,
      )
    }
    await screen('desktop')
    await btn('Actual size', remote).click()
    await btn('Interact', remote).click()
    await btn('Fit screen', remote).click()
    statsRow.desktopZoom = true
    const box = await remote.locator('#display canvas').first().boundingBox()
    await page.mouse.click(box.x + box.width * 0.35, box.y + box.height * 0.36)
    await page.keyboard.type('echo desktop >> sketch.txt', { delay: 30 })
    await page.keyboard.press('Enter')
    await delay(1200)
    await btn('Disconnect', remote).click()
    await btn('Release', row(pc)).click()
    await submit('Confirm')
    await ready(pc, (s) => s.state === 'ready' && s.online && !s.owner_mode)
    const listing = await call({
      op: 'task.submit',
      computer: pc,
      tool: 'file.get',
      input: { name: 'sketch.txt' },
      key: pc,
    })
    for (let i = 0; i < 18; i++) {
      const done = await call({ op: 'task.get', id: listing.id })
      if (done.state === 'succeeded') {
        assert.equal(Buffer.from(done.result.data, 'base64').toString(), 'note\ndesktop\n')
        statsRow.fileVerified = true
        statsRow.desktopInput = true
        break
      }
      await delay(200)
    }
    assert(statsRow.fileVerified)
    if (measure) {
      assert.deepEqual(errors, [])
      stats.push(statsRow)
      console.log('viewer', statsRow.desktopDrawnMs, statsRow.desktopAssets, statsRow.reconnectMs)
      return
    }
    for (const [tab, name, action] of [
      ['Bots', bot, 'Deploy bot'],
      ['Apps', app, 'Deploy app'],
    ]) {
      console.log(tab, width)
      await btn(tab).click()
      await btn(action).click()
      await dlg.locator('[name=name]').fill(name)
      await dlg.locator('[name=runtime]').selectOption('runc')
      assert.equal(await dlg.locator('[name=program]').inputValue(), '')
      if (tab === 'Bots') {
        await btn('Load sample code', dlg).click()
        await page.waitForFunction(
          () => document.querySelector('[name=entry]')?.value === 'notes.py',
        )
      } else
        await dlg
          .locator('[name=program]')
          .fill(
            '<h1>Small Garden</h1><p>Ready for the season.</p><img src="https://unrelated.invalid/x"><script>window.parent.location.hash="unsafe"</script>',
          )
      await submit('Deploy')
      await see(row(name).getByText('Serving', { exact: true }))
      if (tab === 'Bots') {
        await btn('Chat', row(bot)).click()
        for (let n = 1; n <= 2; n++) {
          await dlg.getByLabel('Message', { exact: true }).fill('cloud')
          await btn('Send', dlg).click()
          await dlg.getByText('#' + n + ' cloud', { exact: true }).waitFor()
        }
        await screen('conversation')
        await btn('Close', dlg).click()
        statsRow.chat = true
      } else {
        await btn('Preview', row(app)).click()
        await dlg.locator('.site h1').getByText('Small Garden').waitFor()
        await screen('app')
        assert.equal(new URL(page.url()).hash, '')
        await btn('Close', dlg).click()
        await btn('Computers').click()
        await btn('Snapshots', row(pc)).click()
        await btn('Create snapshot', dlg).click()
        await dlg.locator('[name=snapshot]').fill('winter')
        await btn('Create snapshot', dlg).click()
        await btn('Publish app', dlg).click()
        await dlg.locator('[name=name]').fill(app)
        await dlg.locator('[name=version]').fill('1')
        await dlg.locator('[name=runtime]').selectOption('runc')
        await dlg.getByLabel('sketch.txt', { exact: true }).check()
        assert(!(await dlg.getByLabel('private.txt', { exact: true }).isChecked()))
        assert.equal(await dlg.locator('[name=entry]').inputValue(), 'index.html')
        await screen('publish')
        await submit('Publish app')
        await see(row(app).getByText('v2', { exact: true }))
        await btn('Preview', row(app)).click()
        await dlg.locator('.site h1').getByText('Winter').waitFor()
        await btn('Close', dlg).click()
        const asset = await call({ op: 'app.request', name: app, path: '/sketch.txt' })
        assert.equal(Buffer.from(asset.data, 'base64').toString(), 'note\ndesktop\n')
        assert.equal(
          (await call({ op: 'app.request', name: app, path: '/private.txt' })).status,
          404,
        )
        await btn('Versions', row(app)).click()
        await dlg.locator('.releaseSource summary').click()
        await dlg.locator('.releaseSource bdi').getByText('sketch.txt').waitFor()
        statsRow.publishedSnapshot = true
        await btn('Roll back', dlg).click()
        await submit('Confirm')
        await see(row(app).getByText('v3', { exact: true }))
        await btn('Preview', row(app)).click()
        await dlg.locator('.site h1').getByText('Small Garden').waitFor()
        await btn('Close', dlg).click()
        statsRow.rollBack = true
      }
    }
    await btn('Computers').click()
    await see(btn('Sleep', row(pc)))
    await btn('Details', row(pc)).click()
    await dlg
      .getByText(/Last saved/)
      .first()
      .waitFor()
    await btn('Autosave', dlg).click()
    assert.equal(await dlg.locator('[name=everySeconds]').inputValue(), '60')
    await dlg.locator('[name=everySeconds]').selectOption('300')
    await submit('Confirm change')
    await ready(pc, (r) => r.autosave_seconds === 300)
    statsRow.autosave = true
    await btn('Details', row(pc)).click()
    await dlg
      .getByText(/300 seconds/)
      .first()
      .waitFor()
    await btn('Sleep', dlg).click()
    await submit('Confirm')
    await see(btn('Start', row(pc)))
    await btn('Details', row(pc)).click()
    await btn('Resize', dlg).click()
    await dlg.locator('[name=storageMiB]').selectOption('32')
    await submit('Confirm change')
    await ready(pc, (row) => row.storage_mib === 32)
    statsRow.resize = true
    await btn('Details', row(pc)).click()
    await btn('Delete computer', dlg).click()
    await dlg.locator('[name=confirm]').fill('wrong-name')
    await btn('Delete computer', dlg).click()
    await dlg.getByText('Enter the exact name.').waitFor()
    await dlg.locator('[name=confirm]').fill(pc)
    await submit('Delete computer')
    await ready(pc, (row) => row.state === 'deleted')
    statsRow.deleteGuard = true
    assert.equal((await call({ op: 'app.request', name: app, path: '/' })).status, 200)
    await page.locator('#locale').selectOption('zh-CN')
    await btn('Bot 托管').click()
    await btn('对话', row(bot)).waitFor()
    await screen('bot')
    await btn('退出').click()
    assert.equal(await page.locator('#credential').inputValue(), '')
    assert.deepEqual(errors, [])
    stats.push(statsRow)
  } catch (e) {
    if (snapshots) await page.screenshot({ path: join(snapshots, 'failure-' + width + '.png') })
    console.log(
      'browser errors',
      errors,
      await page.locator('#remoteStatus,#editError,#notice').allTextContents(),
    )
    throw e
  } finally {
    await page.close()
    for (const [kind, name] of [
      ['bot', bot],
      ['app', app],
    ]) {
      const x = await call({ op: kind + '.get', name })
      if (x.version) await call({ op: kind + '.stop', name, version: x.version, confirm: name })
    }
    const binding = (await call({ op: 'computer.bindings' })).items.find(
      (r) => r.context === 'thread-' + pc && r.computer === pc,
    )
    if (binding) await call({ op: 'computer.unbind', context: binding.context, id: binding.id })
    const old = await call({ op: 'computer.get', computer: pc })
    if (old.owner_mode) await call({ op: 'session.discard', computer: pc, confirm: pc })
    if (old.state) await call({ op: 'computer.delete', computer: pc, confirm: pc })
  }
}
try {
  for (const width of measure ? [1320, 390, 390, 1320] : quota ? [1320, 390, 320] : [1320, 390])
    await run(width)
  console.log(
    JSON.stringify({
      test: onlyDisk ? 'development-console' : measure ? 'first-paint' : 'product-console',
      widths: stats,
      approvedDestinations: true,
    }),
  )
} finally {
  await browser.close()
}
