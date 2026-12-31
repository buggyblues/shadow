import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { type Browser, chromium, expect, type Page, test } from '@playwright/test'
import { isolatedStudio } from './isolated-studio'

const { SHADOW_TEST_DESKTOP_APP, SHADOW_TEST_ELECTRON } = process.env
test.skip(
  !SHADOW_TEST_DESKTOP_APP ||
    !SHADOW_TEST_ELECTRON ||
    !process.env.SHADOW_TEST_CREATIVE ||
    process.env.SHADOW_TEST_BROWSER !== '1',
  'Needs an isolated built Ninoid desktop and Studio site',
)
test.use({ trace: 'off' })

const entries = ['community', 'messages', 'computer'] as const
function launch(view: Page, id: (typeof entries)[number] | 'notifications') {
  return view.locator(
    id === 'notifications'
      ? '#studioNotifications'
      : 'button[data-workspace="ninoid.' + id + '.home"]',
  )
}

test('Desktop keeps a local canvas intact across all four authenticated service handoffs', async ({}, info) => {
  test.setTimeout(240000)
  const profile = await mkdtemp(join(tmpdir(), 'ninoid-services-'))
  const { origin, password, close } = await isolatedStudio()
  let browser: Browser | undefined
  const app = spawn(
    resolve(SHADOW_TEST_ELECTRON!),
    [
      resolve(SHADOW_TEST_DESKTOP_APP!),
      '--user-data-dir=' + join(profile, 'user'),
      '--proxy-server=direct://',
      '--remote-debugging-port=0',
      '--use-mock-keychain',
    ],
    {
      cwd: profile,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: {
        PATH: process.env.PATH,
        HOME: profile,
        USERPROFILE: profile,
        TMPDIR: process.env.TMPDIR,
        LANG: 'zh_CN.UTF-8',
        NINOID_DESKTOP_ISOLATED: '1',
        NINOID_DESKTOP_DATA: join(profile, 'data'),
        NINOID_CONNECTOR_ROOT: join(profile, 'connectors'),
        NINOID_BOTS_ROOT: join(profile, 'bots'),
        NINOID_DESKTOP_TEST_BACKGROUND: '1',
        NINOID_DESKTOP_FIXED_ORIGIN: '1',
        NINOID_PLATFORM_URL: origin,
      },
    },
  )
  const closed = once(app, 'close')
  let output = ''
  let endpoint = ''
  app.stderr.setEncoding('utf8').on('data', (chunk) => {
    output = (output + chunk).slice(-1024)
    const match =
      /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[a-f0-9-]+)\s/.exec(
        output,
      )
    if (match) endpoint = match[1]
  })
  try {
    await expect.poll(() => !!endpoint, { timeout: 40000 }).toBe(true)
    // The native project library is the first document, even with a configured origin.
    const connect = async () => {
      const instance = await chromium.connectOverCDP(endpoint)
      browser = instance
      const [context] = instance.contexts()
      await context.route(/^https?:/, (route) => {
        const url = new URL(route.request().url())
        return url.protocol === 'http:' && url.hostname === '127.0.0.1'
          ? route.continue()
          : route.abort()
      })
      return context
    }
    const inspector = new URL(endpoint)
    inspector.protocol = 'http:'
    await expect
      .poll(
        async () => {
          const targets = (await (await fetch(inspector.origin + '/json/list')).json()) as {
            url: string
          }[]
          return targets.some(
            ({ url }) => url.startsWith('file:') && url.endsWith('/projects.html'),
          )
        },
        { timeout: 30000, intervals: [40, 80, 160] },
      )
      .toBe(true)
    let context = await connect()
    const find = async (matches: (url: URL) => boolean) => {
      const current = () => context.pages().find((p) => p.url() && matches(new URL(p.url())))
      await expect.poll(() => !!current(), { timeout: 40000 }).toBe(true)
      return current()!
    }
    const library = (url: URL) =>
      url.protocol === 'file:' && url.pathname.endsWith('/projects.html')
    const first = await find(library)
    await expect(first.locator('#create')).toBeVisible()
    await expect(first.locator('[data-go=services]')).toBeVisible()
    await first.locator('#libraryAccount').click()
    const cdp = await browser!.newBrowserCDPSession()
    await expect
      .poll(async () =>
        (await cdp.send('Target.getTargets')).targetInfos.some((t) =>
          t.url.startsWith(origin + '/community/sign-in'),
        ),
      )
      .toBe(true)
    await cdp.detach()
    await browser!.close()
    context = await connect()
    const home = await find(library)
    const platform = await find(
      (url) => url.origin === origin && url.pathname === '/community/sign-in',
    )
    const login = await platform.evaluate(async (secret) => {
      const result = await fetch('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'team@example.test', password: secret }),
      })
      if (!result.ok) throw Error('Local account sign in: ' + result.status)
      return (await result.json()).user.id
    }, password)
    expect(login).toBeTruthy()
    const id = await platform.evaluate(async (clientId) => {
      const result = await fetch('/api/v1/studio/projects', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'Idempotency-Key': clientId,
        },
        body: JSON.stringify({ name: 'Cloud production', clientId }),
      })
      if (!result.ok) throw Error('Desktop project creation: ' + result.status)
      return (await result.json()).id
    }, randomUUID())
    expect(id).toBeTruthy()
    await platform.goto(origin + '/community/portfolio')
    const cloudProject = home
      .locator('article[data-location=cloud]')
      .filter({ hasText: 'Cloud production' })
    await cloudProject.getByText('Cloud production', { exact: true }).click()
    await expect(platform).toHaveURL(origin + '/studio/projects/' + id)
    await expect(platform.locator('#canvasWorkspace')).toBeVisible({
      timeout: 40000,
    })
    for (const key of entries) await expect(launch(platform, key)).toBeVisible()
    await launch(platform, 'messages').click()
    await expect(
      platform
        .frameLocator('iframe[data-ninoid-service="messages"]')
        .locator('.cloud-compose textarea'),
    ).toBeVisible()
    await expect(platform.locator('iframe[data-ninoid-service="notifications"]')).toHaveCount(1)
    await platform.screenshot({ path: info.outputPath('desktop-cloud.png') })
    console.log('Desktop cloud project mounted its default plugins')
    await platform.locator('#appLogo').click()
    await expect(
      home.locator('article[data-location=cloud]').filter({ hasText: 'Cloud production' }),
    ).toBeVisible()
    await home.click('#create')
    await home.fill('dialog[open] input[name=title]', 'Private storyboard')
    await home.click('dialog[open] button[type=submit]')
    const local = await find((url) => url.hostname === '127.0.0.1' && url.origin !== origin)
    await expect(local.locator('#canvasWorkspace')).toBeVisible({
      timeout: 50000,
    })
    await expect(local.locator('iframe[data-ninoid-service]')).toHaveCount(0)
    const editorUrl = local.url()
    const canvas = await local.locator('#canvasWorkspace').elementHandle()
    await local.screenshot({ path: info.outputPath('desktop-local.png') })
    for (const [entry, destination] of [
      ['community', '/community/'],
      ['messages', '/community/cloud?tab=chat'],
      ['computer', '/community/cloud?tab=computers'],
      ['notifications', '/community/portfolio'],
    ] as const) {
      await launch(local, entry).click({ timeout: 15000 })
      const destinationUrl = origin + destination
      const hub = await find((url) => url.href === destinationUrl)
      if (entry === 'notifications') await expect(hub.locator('.hub-notices')).toBeVisible()
      else await expect(hub.locator('#community-main')).toBeVisible()
      await expect(hub.locator('iframe[data-ninoid-service]')).toHaveCount(0)
      expect(
        await hub.evaluate(async () => (await (await fetch('/api/v1/session')).json()).user.id),
      ).toBe(login)
      await hub.locator('.hub-resume-editor').click()
      await expect.poll(() => local.evaluate(() => document.visibilityState)).toBe('visible')
      expect(local.url()).toBe(editorUrl)
      expect(await canvas.evaluate((el) => el.isConnected)).toBe(true)
      await expect(local.locator('iframe[data-ninoid-service]')).toHaveCount(0)
      console.log('Restored same local canvas after ' + entry)
    }
  } finally {
    await browser?.close().catch(() => {})
    if (app.exitCode === null && !app.signalCode) app.kill()
    const timer = setTimeout(() => app.kill('SIGKILL'), 10000)
    try {
      await closed
    } finally {
      clearTimeout(timer)
    }
    await close()
    await rm(profile, { recursive: true, force: true, maxRetries: 4 })
  }
})
