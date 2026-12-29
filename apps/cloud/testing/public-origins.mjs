// Read-only release smoke. No user credentials or fixtures.
import { strict as assert } from 'node:assert'
import { resolve4 } from 'node:dns/promises'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { connect } from 'node:tls'
import { verifyPublicDocuments } from './public-documents.mjs'

const { chromium, expect } = createRequire(
  new URL('../../../apps/web/package.json', import.meta.url),
)('@playwright/test')
const rules = []
for (const sub of ['hub', 'api', 'studio', 'community']) {
  const hostname = sub + '.ninoid.com'
  const [address] = await resolve4(hostname)
  const socket = connect({
    host: address,
    servername: hostname,
    port: 443,
    rejectUnauthorized: true,
  })
  socket.setTimeout(12000, () => socket.destroy(new Error('TLS timeout')))
  await once(socket, 'secureConnect')
  assert.ok(socket.authorized)
  console.log(hostname, address, socket.getPeerCertificate().valid_to)
  rules.push('MAP ' + hostname + ' ' + address)
  socket.end()
}
const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  args: ['--proxy-server=direct://', '--host-resolver-rules=' + rules.join(',')],
})
try {
  const page = await browser.newPage({ locale: 'zh-CN' })
  page.setDefaultTimeout(45000)
  const errors = []
  page.on('pageerror', (error) => errors.push(error.name))
  await page.route('**/*', (route) => {
    const req = route.request(),
      url = new URL(req.url())
    // The site's read-only anonymous session check uses POST with an empty object.
    const anonymous =
      req.method() === 'POST' && url.pathname === '/api/auth/relay' && req.postData() === '{}'
    return ['GET', 'HEAD', 'OPTIONS'].includes(req.method()) || anonymous
      ? route.continue()
      : route.abort()
  })
  const root = 'https://hub.ninoid.com/'
  await verifyPublicDocuments(browser, new URL(root).origin, expect)
  const response = await page.goto(root)
  assert.equal(response.status(), 200)
  assert.equal(response.request().redirectedFrom(), null)
  await expect(page.locator('link[rel=canonical]')).toHaveAttribute('href', root)
  await expect(page.locator('.launch-brand')).toHaveAccessibleName('Ninoid Hub')
  await expect(page.locator('.header-capsule--left a[href^="/community"]')).toHaveCount(0)
  await page.locator('.header-capsule--left a[href="/templates"]').click()
  await expect(page).toHaveURL(root + 'templates')
  await page.reload()
  await expect(page.locator('.c-topbar')).toBeVisible()
  for (const from of [
    root,
    ...(process.env.NINOID_STAGING_HUB === '1' ? [] : ['https://community.ninoid.com/']),
  ]) {
    const moved = await page.goto(from + 'community/templates?scope=public')
    await expect(page).toHaveURL(root + 'templates?scope=public')
    const redirect = moved.request().redirectedFrom()
    assert.equal((await redirect.response()).status(), 308)
    assert.equal(redirect.redirectedFrom(), null)
  }
  console.log('Hub root, template route, canonical URL and 308 verified')
  let directory
  for (const url of [
    root + 'sign-in?mode=register',
    'https://studio.ninoid.com/',
    'https://api.ninoid.com/community/sign-in',
  ]) {
    await page.goto(url)
    if (url.includes('mode=register')) {
      await expect(page.locator('.launch-login input[autocomplete=name]')).toBeVisible()
    } else {
      for (const provider of ['google', 'github'])
        await expect(
          page.locator('.account-methods [data-provider="' + provider + '"]'),
        ).toBeVisible()
      await page.locator('.account-methods button:not(:has([data-provider]))').click()
    }
    await expect(page.locator('form input[type=email]').first()).toBeVisible()
    await expect(page.locator('form input[type=password]').first()).toBeVisible()
    const methods = await page.evaluate(async () => (await fetch('/api/auth/methods')).json())
    const checks = await page.evaluate(async () => {
      const paths = [
        '/health',
        '/health/ready',
        '/api/cloud/sandbox-workspaces/quota/usage',
        '/api/cloud/computers',
        '/api/cloud/hostings',
        '/api/v1/hosted-apps',
        '/api/v1/project-services',
        '/api/v1/notification-center',
      ]
      return Promise.all(
        paths.map(async (path) => {
          const res = await fetch(path, {
            credentials: 'omit',
            redirect: 'error',
            cache: 'no-store',
          })
          const response = await res.json()
          return {
            path,
            status: res.status,
            result: response.code?.toLowerCase() ?? response.status,
          }
        }),
      )
    })
    assert.equal(new URL(page.url()).origin, new URL(url).origin)
    for (const { path, status, result } of checks) {
      assert.equal(status, path.startsWith('/health') ? 200 : 401, url + ' ' + path)
      const expected =
        path === '/health' ? 'ok' : path === '/health/ready' ? 'ready' : 'authentication_required'
      assert.equal(result, expected, url + ' ' + path)
    }
    assert.equal(methods.issuer, 'https://api.ninoid.com')
    await expect(page.locator('.launch-login .ninoid-docs a')).toHaveCount(2)
    assert.deepEqual([...methods.providers].sort(), ['github', 'google'])
    console.log(new URL(url).hostname, 'Ninoid account UI', methods.providers)
    const published = await page.evaluate(async () => {
      const get = async (path) => {
        const result = await fetch('/api/v1/' + path, { credentials: 'omit', redirect: 'error' })
        if (!result.ok) throw Error('Catalog response ' + result.status)
        return result.json()
      }
      const [catalog, templates] = await Promise.all([
        get('workbench/catalog'),
        get('studio/project-templates'),
      ])
      const byId = (a, b) => a.id.localeCompare(b.id)
      return {
        plugins: catalog.items
          .map(({ id, version, digest }) => ({ id, version, digest }))
          .sort(byId),
        templates: templates.items
          .map(({ id, version, plugins }) => ({ id, version, plugins }))
          .sort(byId),
        defaultTemplate: templates.defaultTemplateId,
      }
    })
    assert.ok(published.plugins.every((row) => row.id && row.version && row.digest))
    assert.ok(published.plugins.some((row) => row.id === 'ninoid.skill-store'))
    assert.ok(published.templates.some((row) => row.id === published.defaultTemplate))
    if (directory) assert.deepEqual(published, directory)
    else directory = published
  }
  console.log(
    'Matching public catalogs on all three hosts',
    directory.plugins.length,
    'packages,',
    directory.templates.length,
    'templates',
  )
  assert.deepEqual(errors, [])
  console.log(
    'Account and creative readiness, private resources and notifications checked without credentials',
  )
} finally {
  await browser.close()
}
