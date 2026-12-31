// Use only a fresh hosting-test lab. No account, provider or admin token is required.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { consoleFixture } from './console_fixture.mjs'
import { translate } from '../web/locales.js'

const { launch, origin, read, rpc } = consoleFixture('hosting-test')
const screenshots = process.env.NINOID_SCREENSHOTS
const project = (op, fields) => rpc('demo', op, fields)
const before = await project('computer.list')
assert.equal(before.items.length, 0)
const browser = await launch()
const issues = []
const deployments = []
const suffix = randomBytes(3).toString('hex')
const assistant = 'checklist-' + suffix
const website = 'board-' + suffix
// A user's deterministic program. No built-in model, network or hidden tools.
const program = `import json, sys
for line in sys.stdin:
    event = json.loads(line)
    if event["type"] == "hello":
        print(json.dumps({"type":"ready","protocol":1}), flush=True)
        continue
    tasks = event["state"].get("items", [])
    if event["text"].startswith("+ "):
        tasks.append(event["text"][2:100])
    tasks = tasks[-10:]
    reply = " / ".join(tasks) or "empty"
    print(json.dumps({"id":event["id"],"reply":reply,"state":{"items":tasks}}), flush=True)
`
async function run(width, language, publish) {
  const page = await browser.newPage({
    viewport: { width, height: 920 },
    isMobile: width < 600,
    hasTouch: width < 600,
    locale: language,
  })
  const t = (key) => translate(language, key)
  const button = (key, scope = page) => scope.getByRole('button', { name: t(key), exact: true })
  const dialog = page.locator('#editor')
  const service = (name) =>
    page.locator('#panel article').filter({ has: page.getByText(name, { exact: true }) })
  const field = (name) => dialog.locator('[name=' + name + ']')
  const upload = (name, buffer) =>
    dialog.locator('input[type=file]').setInputFiles({
      name,
      buffer,
      mimeType: 'application/octet-stream',
    })
  async function fit(stage) {
    assert(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      stage + ' page width',
    )
    if (await dialog.isVisible())
      assert(
        await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth),
        stage + ' dialog width',
      )
    if (screenshots)
      await page.screenshot({
        path: join(screenshots, stage + '-' + width + '.png'),
        fullPage: true,
      })
  }
  async function login() {
    await page.goto(origin)
    await page.locator('#credential').fill(read('demo.token'))
    await page.locator('#credential').press('Enter')
    await page.locator('.hosting').waitFor()
    assert.equal(await page.locator('[aria-current=page]').innerText(), t('hosting'))
    assert.equal(await page.locator('#credential').inputValue(), '')
    assert.equal(await page.locator('.hostingRoutes section').count(), 3)
    assert((await page.locator('.assistantRoute').innerText()).includes(t('connectPA')))
  }
  async function deploy(name) {
    await field('name').fill(name)
    await field('runtime').selectOption('runc')
    await button('deploy', dialog).click()
    await dialog.waitFor({ state: 'hidden' })
    await service(name).getByText(t('serving'), { exact: true }).waitFor()
  }
  async function message(session, text, reply) {
    await field('session').fill(session)
    await field('message').fill(text)
    await button('send', dialog).click()
    await dialog.locator('.response').last().filter({ hasText: reply }).waitFor()
    assert.equal(await dialog.locator('.response').last().innerText(), reply)
  }

  page.setDefaultTimeout(18000)
  page.on('pageerror', (e) => issues.push(e.message))
  page.on('request', (request) => {
    if (new URL(request.url()).origin !== origin) issues.push('external request')
    if (request.method() !== 'POST') return
    const { op } = request.postDataJSON()
    if (op.startsWith('computer.') && op !== 'computer.list' && op !== 'computer.options')
      issues.push(op)
    if (op.endsWith('.deploy')) deployments.push(op)
  })
  try {
    await login()
    assert.equal(
      await page.locator('.hosting article').getByText(t('stopped'), { exact: true }).count(),
      0,
    )
    await fit('hosting')
    await button('newBot').click()
    assert.equal(await field('program').inputValue(), '')
    assert((await dialog.locator('#help').innerText()).includes(t('botHelp')))
    await button('useSample', dialog).click()
    await page.waitForFunction(() => document.querySelector('[name=entry]')?.value === 'notes.py')
    const example = readFileSync(new URL('../examples/notes.py', import.meta.url), 'utf8')
    assert.equal(await field('program').inputValue(), example)
    assert(await button('useSample', dialog).isDisabled())
    for (const [filename, bytes] of [
      ['not-a-bot.html', Buffer.from('<p>no</p>')],
      ['bad.py', Buffer.from([255])],
      ['empty.py', Buffer.alloc(0)],
      ['large.py', Buffer.alloc(96 * 1024, 65)],
    ]) {
      await upload(filename, bytes)
      await dialog.getByText(t('badUpload'), { exact: true }).waitFor()
      assert(await button('deploy', dialog).isDisabled())
      assert.equal(await field('program').inputValue(), example)
    }
    await upload('checklist.py', Buffer.from(program))
    await page.waitForFunction(
      () => document.querySelector('[name=entry]')?.value === 'checklist.py',
    )
    assert.equal(await field('program').inputValue(), program)
    assert(await button('deploy', dialog).isEnabled())
    await fit('upload')
    if (!publish) {
      await button('cancel', dialog).click()
      await button('newApp').click()
      assert(await button('deploy', dialog).isEnabled())
      assert.equal(await field('program').inputValue(), '')
      await button('useSample', dialog).click()
      assert((await field('program').inputValue()).includes(t('firstSite')))
      await button('cancel', dialog).click()
      await button('openComputers').click()
      await page.locator('.sceneGrid').waitFor()
      return
    }
    await deploy(assistant)
    await button('chat', service(assistant)).click()
    await message('desk', '+ Review release', 'Review release')
    await message('other', 'list', 'empty')
    await button('close', dialog).click()
    await button('hosting').click()
    await button('newApp').click()
    await upload('index.html', Buffer.from('<h1>Project board</h1>'))
    await page.waitForFunction(() =>
      document.querySelector('[name=program]')?.value.includes('Project board'),
    )
    await deploy(website)
    await button('previewApp', service(website)).click()
    await dialog.locator('.site h1').getByText('Project board').waitFor()
    await button('close', dialog).click()
    await button('logout').click()
    await login()
    await button('bots').click()
    await button('chat', service(assistant)).click()
    await message('desk', 'list', 'Review release')
    await button('close', dialog).click()
    await button('hosting').click()
    await page.locator('.hosting').waitFor()
    await button('chat', service(assistant)).waitFor()
    await button('previewApp', service(website)).waitFor()
    assert.equal(
      await page.locator('.hosting article').getByText(t('stopped'), { exact: true }).count(),
      0,
    )
    await fit('services')
    assert.equal((await project('computer.list')).items.length, 0)
  } catch (e) {
    if (screenshots) await page.screenshot({ path: join(screenshots, 'failure-' + width + '.png') })
    throw e
  } finally {
    await page.close()
  }
}
try {
  for (const [width, language, publish] of [
    [1320, 'zh-CN', true],
    [390, 'en', false],
    [320, 'zh-CN', false],
  ]) {
    await run(width, language, publish)
    console.log('checked', width, language)
  }
  assert.deepEqual(issues, [])
  assert.deepEqual(deployments, ['bot.deploy', 'app.deploy'])
  console.log(
    JSON.stringify({
      test: 'hosting-console',
      widths: [1320, 390, 320],
      invalidFiles: 4,
      noComputer: true,
      programUpload: true,
      privatePreview: true,
      sessionIsolation: true,
      stateAfterSignOut: true,
    }),
  )
} finally {
  await browser.close()
  for (const [kind, name] of [
    ['app', website],
    ['bot', assistant],
  ]) {
    const { items } = await project(kind + '.list')
    const service = items.find((s) => s.name === name)
    if (service) await project(kind + '.stop', { name, version: service.version, confirm: name })
  }
}
