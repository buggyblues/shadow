// Exercise a built Ninoid main process and a separate browser with only
// loopback accounts. No code, cookie or provider credential leaves the test.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const { _electron, chromium, expect } = createRequire(join(root, 'apps/web/package.json'))(
  '@playwright/test',
)
const env = process.env
if (
  !env.SHADOW_TEST_CREATIVE ||
  env.SHADOW_TEST_BROWSER !== '1' ||
  env.SHADOW_TEST_RUSTFS !== '1' ||
  !env.SHADOW_TEST_ELECTRON ||
  !env.SHADOW_TEST_DESKTOP_APP
)
  throw Error(
    'Specify the isolated browser fixture, Electron executable and built application folder',
  )
const profile = await mkdtemp(join(tmpdir(), 'desktop-sign-in-'))
const child = spawn(
  'node_modules/.bin/tsx',
  ['__tests__/fixtures/platform-session.ts', '--desktop-oauth'],
  {
    cwd: join(root, 'apps/server'),
    stdio: ['pipe', 'pipe', 'inherit'],
  },
)
const closed = once(child, 'close')
let app, browser
try {
  let origin = ''
  for await (const line of createInterface({ input: child.stdout })) {
    if (line.startsWith('PLATFORM ')) {
      origin = line.slice(9)
      break
    }
  }
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
  const capabilities = await fetch(origin + '/api/v1/platform')
  assert.equal(capabilities.status, 200)
  assert.equal((await capabilities.json()).name, 'Ninoid')
  console.log('Isolated Ninoid platform ready')
  const local = (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
  browser = await chromium.launch({ executablePath: env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH })
  const external = await browser.newContext()
  await external.route('**/*', local)
  const web = await external.newPage()
  app = await _electron.launch({
    executablePath: resolve(env.SHADOW_TEST_ELECTRON),
    args: ['--proxy-server=direct://', resolve(env.SHADOW_TEST_DESKTOP_APP)],
    env: {
      PATH: env.PATH,
      HOME: env.HOME,
      TMPDIR: env.TMPDIR,
      LANG: 'zh_CN.UTF-8',
      NINOID_DESKTOP_ISOLATED: '1',
      NINOID_DESKTOP_DATA: profile,
      NINOID_DESKTOP_TEST_BACKGROUND: '1',
      NINOID_DESKTOP_FIXED_ORIGIN: '1',
      NINOID_PLATFORM_URL: origin,
    },
    timeout: 50000,
  })
  const context = app.context()
  await context.route(/^https?:/, local)
  const signIn = origin + '/community/sign-in'
  const surface = () => context.pages().find((p) => p.url().split('?')[0] === signIn)
  try {
    await expect.poll(() => !!surface(), { timeout: 40000 }).toBe(true)
  } catch (error) {
    console.error(
      'Desktop views',
      context.pages().map((p) => p.url().split('?')[0].split('#')[0].slice(-60)),
    )
    throw error
  }
  console.log('Desktop sign-in reached')
  const page = surface()
  page.setDefaultTimeout(16000)
  // Observe the normal OS handoff without opening the user's default browser.
  await app.evaluate(({ shell }) => {
    const opened = []
    shell.openExternal = async (url) => {
      opened.push(url)
    }
    shell.openExternal.testTargets = opened
  })
  async function launch(button) {
    await button.click()
    await expect
      .poll(() => app.evaluate(({ shell }) => shell.openExternal.testTargets.length))
      .toBe(1)
    return app.evaluate(({ shell }) => shell.openExternal.testTargets.shift())
  }
  for (const leaf of ['privacy', 'terms']) {
    const target = await launch(page.locator('.ninoid-docs a[href="/community/' + leaf + '"]'))
    assert.equal(target, origin + '/community/' + leaf)
    await web.goto(target)
    await expect(web.locator('main h1')).toBeVisible()
    assert.equal(page.url().split('?')[0], signIn)
  }
  console.log('Public documents opened in the browser, preserving the desktop sign-in view')
  async function authorize(provider, destination) {
    const button = page
      .locator('.account-methods button')
      .filter({ hasText: provider === 'google' ? /Google/ : /GitHub/ })
    const target = new URL(await launch(button))
    assert.equal(target.origin, origin)
    assert.match(target.pathname, /^\/api\/auth\/federation\/launch\/[A-Za-z0-9_-]{43}$/)
    assert.ok(!target.search && !target.hash)
    const launched = await external.request.get(target.href, { maxRedirects: 0 })
    assert.equal(launched.status(), 303)
    const authorize = new URL(launched.headers().location)
    assert.equal(
      authorize.origin,
      provider === 'google' ? 'https://accounts.google.com' : 'https://github.com',
    )
    const params = authorize.searchParams
    assert.equal(params.get('client_id'), 'test-' + provider)
    assert.equal(params.get('code_challenge_method'), 'S256')
    const callback = origin + '/api/auth/callback/' + provider
    assert.equal(params.get('redirect_uri'), callback)
    // Never visit the real authorization endpoint. The fixture token server
    // checks the challenge against the verifier from this exact launch.
    await web.goto(
      callback +
        '?' +
        new URLSearchParams({ state: params.get('state'), code: params.get('code_challenge') }),
    )
    await expect(web).toHaveURL(origin + '/community/oauth/device')
    const code = await web.locator('.account-callback output').innerText()
    assert.ok(/^\d{8}$/.test(code))
    const deviceForm = page.locator('.account-providers form')
    const input = deviceForm.locator('input')
    const submit = deviceForm.locator('button[type=submit]')
    await input.fill(code.substring(0, 7))
    await expect(submit).toBeDisabled()
    await input.fill(code)
    await Promise.all([page.waitForEvent('load'), submit.click()])
    await expect(page).toHaveURL(origin + '/community/' + destination, { timeout: 20000 })
    await expect(page.locator('.c-top-avatar')).toBeVisible()
    // The external browser displays the code but never receives a session.
    assert.equal(await web.evaluate(async () => (await fetch('/api/v1/session')).json()), null)
    const account = await page.evaluate(
      async () => (await (await fetch('/api/v1/session')).json()).user.id,
    )
    assert.ok(account)
    console.log(provider + ' desktop handoff completed')
    return account
  }
  const first = await authorize('google', 'portfolio')
  await page.goto(origin + '/community/profile')
  await expect(page.locator('.account-methods button:disabled')).toHaveCount(1)
  assert.equal(await authorize('github', 'profile'), first)
  await expect(page.locator('.account-methods button:disabled')).toHaveCount(2)
  const signOut = async () => {
    assert.ok(
      await page.evaluate(
        async () =>
          (
            await fetch('/api/auth/sign-out', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: '{}',
            })
          ).ok,
      ),
    )
    await page.goto(signIn)
    await expect(page.locator('.account-methods button:enabled')).toHaveCount(2)
  }
  await signOut()
  assert.equal(await authorize('github', 'portfolio'), first)
  // Exercise the actual template and package operations from the authenticated
  // desktop renderer. This helper only runs against the disposable loopback site.
  const installed = await page.evaluate(async (expectedOrigin) => {
    if (location.origin !== expectedOrigin) throw Error('Expected local desktop renderer')
    async function request(path, body) {
      const res = await fetch('/api/v1/studio/' + path, {
        method: body ? 'POST' : 'GET',
        redirect: 'error',
        headers: body
          ? { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() }
          : {},
        body: body ? JSON.stringify(body) : undefined,
      })
      if (!res.ok) throw Error('Desktop cloud operation failed: ' + res.status + ' ' + path)
      return res.json()
    }
    const templates = await request('project-templates')
    const template = templates.items.find((t) => t.nodeCount > 0)
    if (!template) throw Error('No populated template')
    const { projectId } = await request('concepts', {
      clientId: crypto.randomUUID(),
      title: 'Studio OAuth QA',
      templateId: template.id,
      templateVersion: template.version,
    })
    const prefix = 'projects/' + projectId + '/kernel/'
    const catalog = await request(prefix + 'package-catalog')
    const skill = catalog.items.find(
      (item) => item.id.startsWith('ninoid.skill-') && !template.plugins.includes(item.id),
    )
    if (!skill) throw Error('No optional skill in the project catalog')
    const path = prefix + 'packages/' + skill.id
    const result = await request(path, { expectedRevision: 0, catalogDigest: skill.digest })
    const state = await request(path)
    return {
      template: template.id,
      skill: skill.id,
      matched:
        result.installation.installed &&
        result.installation.digest === skill.digest &&
        state.package.id === skill.id &&
        state.package.version === skill.version,
    }
  }, origin)
  assert.ok(installed.matched)
  console.log(
    'Created cloud project from',
    installed.template,
    'and verified installation of',
    installed.skill,
  )
  await signOut()
  console.log('Independent browser, explicit linking, GitHub return and desktop sign-out verified')
} finally {
  await app?.close().catch(() => {})
  await browser?.close().catch(() => {})
  child.stdin.end()
  await closed
  await rm(profile, { force: true, recursive: true, maxRetries: 4 })
}
