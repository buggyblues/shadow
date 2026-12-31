// Public domains are read-only. Create disposable fixtures only on the local stack.
import assert from 'node:assert/strict'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { connect } from 'node:tls'
import { verifyPublicDocuments } from './public-documents.mjs'

const { chromium, expect } = createRequire(
  new URL('../../../apps/web/package.json', import.meta.url),
)('@playwright/test')
const env = process.env
const local = Boolean(env.NINOID_LOCAL_CA)
const host = (prefix) => prefix + (local ? '.ninoid.test:18443' : '.ninoid.com')
const url = (prefix) => 'https://' + host(prefix)
const api = url('api'),
  community = url('hub'),
  legacy = url('community'),
  studio = url('studio')
const pins = new Set()
for (const origin of [api, community, studio, legacy]) {
  const u = new URL(origin)
  const socket = connect({
    host: local ? '127.0.0.1' : u.hostname,
    servername: u.hostname,
    port: Number(u.port || 443),
    ...(local ? { ca: readFileSync(env.NINOID_LOCAL_CA) } : {}),
  })
  socket.setTimeout(12000, () => socket.destroy(new Error('TLS timeout')))
  await once(socket, 'secureConnect')
  assert.equal(socket.authorized, true)
  const certificate = new X509Certificate(socket.getPeerCertificate().raw)
  assert.ok(certificate.checkHost(u.hostname))
  if (local)
    pins.add(
      createHash('sha256')
        .update(certificate.publicKey.export({ type: 'spki', format: 'der' }))
        .digest('base64'),
    )
  console.log('TLS verified', origin, certificate.validTo)
  socket.end()
}
const browser = await chromium.launch({
  executablePath: env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  args: local
    ? [
        '--host-resolver-rules=MAP *.ninoid.test 127.0.0.1',
        '--ignore-certificate-errors-spki-list=' + [...pins].join(','),
        '--proxy-server=direct://',
        '--proxy-bypass-list=*.ninoid.test',
      ]
    : [],
})
const context = await browser.newContext({
  locale: 'zh-CN',
  viewport: { width: 1390, height: 900 },
})
const page = await context.newPage()
const timeout = 30000
page.setDefaultTimeout(timeout)
const errors = []
const watch = (target) => {
  target.on('pageerror', (e) => {
    console.log('Unhandled UI error', e.name)
    errors.push(e.name)
  })
  target.on('response', (response) => {
    if (response.status() >= 400)
      console.log('HTTP', response.status(), new URL(response.url()).pathname)
  })
  target.on('requestfailed', (req) => {
    if (!/ABORTED/.test(req.failure()?.errorText || ''))
      console.log('Request failed', new URL(req.url()).pathname, req.failure()?.errorText)
  })
}
watch(page)
// Observe the same authenticated socket as Hub. A successful refresh after the
// polling interval cannot prove that invalidations went through the gateway.
function observeSession(target) {
  const connected = new Set()
  const notifications = []
  let revoked = false
  target.on('websocket', (ws) => {
    if (new URL(ws.url()).pathname !== '/socket.io/') return
    ws.on('close', () => connected.delete(ws))
    ws.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string') return
      if (payload.startsWith('40')) connected.add(ws)
      if (!payload.startsWith('42[')) return
      const [event, ...args] = JSON.parse(payload.slice(2))
      if (event === 'auth:session-revoked') revoked = true
      if (event === 'notification:changed') notifications.push(args)
    })
  })
  return {
    connected: () => connected.size === 1,
    revoked: () => revoked && connected.size === 0,
    notifications,
  }
}
const shot = async (name) => {
  if (env.NINOID_SCREENSHOTS)
    await page.screenshot({ path: env.NINOID_SCREENSHOTS + '/' + name + '.png' })
}
async function call(target, path, body, method = body ? 'POST' : 'GET', status = 200) {
  const result = await target.evaluate(
    async ({ path, method, body, key }) => {
      const r = await fetch('/api/' + path, {
        method,
        headers: {
          ...(body ? { 'content-type': 'application/json' } : {}),
          'Idempotency-Key': key,
        },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
      })
      return { status: r.status, data: await r.json().catch(() => null) }
    },
    { path, body, method, key: randomUUID() },
  )
  assert.equal(
    result.status,
    status,
    path + ' returned ' + result.status + ' ' + (result.data?.code || ''),
  )
  return result.data
}
async function run() {
  await verifyPublicDocuments(browser, community, expect, env.NINOID_SCREENSHOTS)
  const initial = await page.goto(community)
  assert.equal(initial.status(), 200)
  assert.equal(initial.request().redirectedFrom(), null)
  await expect(page).toHaveURL(community + '/')
  await expect(page.locator('.c-topbar')).toBeVisible({ timeout })
  await expect(page.locator('.launch-brand')).toHaveAccessibleName('Ninoid Hub')
  await expect(page.locator('link[rel=canonical]')).toHaveAttribute('href', community + '/')
  if (env.NINOID_HUB_MANIFEST) {
    // Verify the running site rather than a file that may be in an unused image directory.
    const { files } = JSON.parse(readFileSync(env.NINOID_HUB_MANIFEST, 'utf8'))
    const entries = Object.keys(files).filter((name) =>
      /^assets\/hub\/index-[\w-]+\.js$/.test(name),
    )
    assert.equal(entries.length, 1)
    await expect(page.locator('script[type=module][src]')).toHaveAttribute(
      'src',
      '/community/' + entries[0],
    )
    for (const file of [...entries, 'studio-access.js']) {
      const hash = await page.evaluate(async (name) => {
        const path = name.startsWith('assets/') ? '/community/' + name : '/' + name
        const res = await fetch(path, { cache: 'no-store', redirect: 'error' })
        if (!res.ok) throw Error('Unable to fetch release asset: ' + res.status)
        const digest = await crypto.subtle.digest('SHA-256', await res.arrayBuffer())
        return Array.from(new Uint8Array(digest), (v) => v.toString(16).padStart(2, '0')).join('')
      }, file)
      assert.equal(hash, files[file].sha256, file)
    }
    console.log('Served entry and private access module match the release manifest')
  }
  await shot('community')
  const templatesLink = page.locator('.header-capsule--left a[href="/templates"]')
  await templatesLink.click()
  await expect(page).toHaveURL(community + '/templates')
  await page.reload()
  await expect(page.locator('.c-topbar')).toBeVisible({ timeout })
  await page.goto(community + '/community/templates?scope=all')
  await expect(page).toHaveURL(community + '/templates?scope=all')
  if (env.NINOID_STAGING_HUB !== '1') {
    const result = await page.goto(legacy + '/community/templates?scope=public')
    await expect(page).toHaveURL(community + '/templates?scope=public')
    const old = result.request().redirectedFrom()
    assert.equal(old.redirectedFrom(), null)
    assert.equal((await old.response()).status(), 308)
  }
  await page.goto(community + '/sign-in?mode=register')
  await expect(page.locator('form input[type=password]')).toBeVisible({ timeout })
  await expect(page.locator('.launch-login .ninoid-docs a[href="/privacy"]')).toBeVisible()
  await expect(page.locator('.launch-login .ninoid-docs a[href="/terms"]')).toBeVisible()
  await shot('register')
  console.log('Hub root, deep links and registration page verified')
  await page.goto(studio)
  await page.locator('.account-methods button:not(:has([data-provider]))').click()
  await expect(page.locator('input[type=email]')).toBeVisible({ timeout })
  await shot('login')
  const methods = await call(page, 'auth/methods')
  assert.equal(methods.issuer, api)
  console.log('Ninoid sign-in', methods.providers)
  if (!local) {
    assert.deepEqual(errors, [])
    return
  }
  const name = 'Willow',
    email = randomUUID() + '@example.test',
    password = randomUUID()
  await page.locator('.c-auth-switch button').first().click()
  const form = page.locator('form').filter({ has: page.locator('input[type=password]') })
  await form.locator('input').first().fill(name)
  await form.locator('input[type=email]').fill(email)
  await form.locator('input[type=password]').fill(password)
  await form.locator('button[type=submit]').click()
  await expect(page).toHaveURL(studio + '/community/portfolio', { timeout })
  const me = await call(page, 'v1/me')
  assert.equal(me.name, name)
  console.log('Started a new account')
  await page.goto(community + '/portfolio')
  await expect(page.locator('.c-top-avatar')).toBeVisible({ timeout })
  assert.equal((await call(page, 'v1/me')).id, me.id)
  await page.goto(api + '/community/portfolio')
  await expect(page.locator('.c-top-avatar')).toBeVisible({ timeout })
  assert.equal((await call(page, 'v1/me')).id, me.id)
  const cookies = (await context.cookies()).filter(
    (entry) => entry.name === '__Host-shadow-session-token',
  )
  assert.equal(cookies.length, 3)
  assert.ok(
    cookies.every((c) => c.secure && c.httpOnly && c.path === '/' && !c.domain.startsWith('.')),
  )
  const devices = await call(page, 'v1/sessions')
  assert.equal(devices.items.length, 1)
  console.log('All three origins share one device')
  const entryModules = new Set()
  page.on('request', (request) => {
    const u = new URL(request.url())
    if (u.origin === community && /\/assets\/(?:[^/]+\/)*index-[^/]+\.js$/.test(u.pathname))
      entryModules.add(u.pathname)
  })
  await page.goto(community + '/portfolio')
  await page.locator('.c-top-avatar').click()
  await expect(page).toHaveURL(community + '/profile')
  await expect(page.locator('.c-signout')).toBeVisible({ timeout: 12000 })
  await shot('profile')
  await page.reload()
  await expect(page.locator('.c-signout')).toBeVisible({ timeout: 12000 })
  assert.equal(entryModules.size, 1, 'Hub loaded multiple URLs for the same entry module')
  assert.match([...entryModules][0], /^\/community\/assets\/hub\/index-/)
  console.log('Profile navigation and refresh verified')
  await page.goto(api + '/community/portfolio')
  await expect(page.locator('.c-top-avatar')).toBeVisible({ timeout })
  const space = await call(page, 'v1/spaces', { name: 'Animation', slug: 'team-' + randomUUID() })
  const doc = await call(
    page,
    'v1/studio/projects',
    {
      name: 'Willow',
      spaceId: space.id,
      clientId: randomUUID(),
      config: { workspacePreset: 'canvas' },
    },
    'POST',
    201,
  )
  const base = 'v1/studio/projects/' + doc.id
  assert.equal((await call(page, base + '/bootstrap')).actor.id, me.id)
  const room = 'v1/project-services/' + doc.id + '/channels/general/messages'
  const templates = await call(page, 'v1/studio/project-templates')
  const catalog = await call(page, 'v1/workbench/catalog')
  assert.ok(catalog.items.length > 0 && templates.items.length > 0)
  console.log('Project catalog', catalog.items.length, 'templates', templates.items.length)
  assert.equal(new URL(page.url()).origin, 'https://api.ninoid.test:18443')
  for (const template of templates.items) {
    const input = {
      clientId: randomUUID(),
      title: 'Studio template QA',
      templateId: template.id,
      templateVersion: template.version,
    }
    const opened = await call(page, 'v1/studio/concepts', input, 'POST', 201)
    assert.deepEqual(await call(page, 'v1/studio/concepts', input, 'POST', 201), opened)
    const initial = await call(page, 'v1/studio/projects/' + opened.projectId + '/bootstrap')
    assert.equal(initial.actor.id, me.id)
    const { items: packages } = await call(
      page,
      'v1/studio/projects/' + opened.projectId + '/kernel/packages',
    )
    const installed = new Set(packages.filter((pkg) => pkg.installed).map((pkg) => pkg.id))
    for (const id of template.plugins)
      assert.ok(installed.has(id), template.id + ' is missing ' + id)
    console.log('Created, retried and reopened template', template.id)
  }
  const second = await browser.newPage({ locale: 'zh-CN' })
  watch(second)
  await second.goto(community + '/sign-in')
  const { user } = await call(second, 'auth/sign-up/email', {
    email: randomUUID() + '@example.test',
    name: 'Editor',
    password: randomUUID(),
  })
  await call(second, room, undefined, 'GET', 404)
  await call(page, 'v1/spaces/' + space.id + '/members', { userId: user.id, role: 'editor' })
  assert.equal((await call(second, base + '/bootstrap')).actor.id, user.id)
  const events = observeSession(page)
  await page.bringToFront()
  await page.goto(studio + '/community/cloud?tab=chat&project=' + doc.id)
  await expect(page.locator('.cloud-compose')).toBeVisible({ timeout })
  await expect.poll(events.connected, { timeout }).toBe(true)
  const text = 'Ninoid private collaboration ' + randomUUID().slice(0, 8)
  const message = { clientId: randomUUID(), content: text, mentionUserIds: [me.id] }
  const receipt = await call(second, room, message)
  assert.deepEqual(await call(second, room, message), receipt)
  await call(second, room, { ...message, content: 'changed' }, 'POST', 409)
  await expect(page.locator('.cloud-lines')).toContainText(text, { timeout: 10000 })
  // Leave the conversation only after it has acknowledged the visible message.
  // Marking the chat read must keep the separate mention available in Hub.
  await expect
    .poll(
      async () => {
        const { items } = await call(page, 'v1/project-services')
        return items.find((item) => item.projectId === doc.id)?.unread
      },
      { timeout },
    )
    .toBe(0)
  await expect.poll(() => events.notifications, { timeout: 10000 }).toEqual([[]])
  console.log('WebSocket notification delivered once without message contents')
  await shot('chat')
  const peerProject = await call(
    page,
    'v1/studio/projects',
    {
      name: 'Shared draft',
      spaceId: space.id,
      clientId: randomUUID(),
      config: { workspacePreset: 'canvas' },
    },
    'POST',
    201,
  )
  const otherChannel = 'v1/project-services/' + peerProject.id + '/channels/general'
  const otherRoom = otherChannel + '/messages'
  await page.goto(community + '/portfolio')
  const center = 'v1/notification-center'
  const bell = page.locator('.hub-bell')
  await expect(bell).toHaveAttribute('data-unread', '1', { timeout })
  const badge = await call(page, center + '?limit=0')
  assert.deepEqual(badge.items, [])
  assert.equal(badge.watermark, null)
  const { items } = await call(page, center)
  assert.equal(items.length, 1)
  assert.equal(items[0].kind, 'project.mention')
  assert.equal(items[0].target.messageId, receipt.id)
  await bell.click()
  const row = page.locator('[data-notice="' + items[0].id + '"]')
  await expect(row).toHaveAttribute('data-source', 'project', { timeout })
  const target = new URL(await row.locator('.hub-notice-link').getAttribute('href'), community)
  assert.equal(target.origin + target.pathname, community + '/cloud')
  assert.deepEqual(Object.fromEntries(target.searchParams), {
    tab: 'chat',
    project: doc.id,
    channel: 'general',
    message: receipt.id,
  })
  await shot('notifications')
  await row.locator('.hub-read-one').click()
  await expect(row).toHaveAttribute('data-read', 'true')
  await expect(bell).toHaveAttribute('data-unread', '0')
  await expect(page).toHaveURL(community + '/portfolio')
  await page.keyboard.press('Escape')
  const mention = (destination) =>
    call(second, destination, {
      ...message,
      clientId: randomUUID(),
      content: 'Update ' + randomUUID(),
    })
  await mention(room)
  const snapshot = await call(page, center + '?limit=1')
  assert.ok(snapshot.watermark)
  await mention(otherRoom)
  const unread = async () => {
    const { items } = await call(page, 'v1/project-services')
    return [doc.id, peerProject.id].map((id) => items.find((i) => i.projectId === id)?.unread)
  }
  await expect.poll(unread, { timeout }).toEqual([1, 1])
  await expect(bell).toHaveAttribute('data-unread', '2', { timeout })
  const marked = await call(page, center + '/read-all', { through: snapshot.watermark }, 'PUT')
  assert.equal(marked.updated, 1)
  assert.equal(marked.unreadCount, 1)
  await expect(bell).toHaveAttribute('data-unread', '1', { timeout })
  await bell.click()
  await page.locator('.hub-read-all').click()
  await expect(bell).toHaveAttribute('data-unread', '0', { timeout })
  await page.keyboard.press('Escape')
  assert.deepEqual(await unread(), [1, 1])
  console.log('Notification snapshots preserve newer mentions and do not mark chats as read')
  const { items: replies } = await call(page, otherRoom)
  const read = otherChannel + '/read'
  const through = replies.at(-1).id
  assert.equal((await call(page, read, { through }, 'PUT')).changed, 1)
  assert.equal((await call(page, read, { through }, 'PUT')).changed, 0)
  assert.deepEqual(await unread(), [1, 0])
  console.log('Project membership, message delivery and isolated, idempotent read receipts')
  for (const key of ['plugins', 'skills', 'computers']) {
    await page.goto(community + '/cloud?tab=' + key)
    if (key === 'plugins' || key === 'skills')
      await expect(page.locator('.c-plugin-list li').first()).toBeVisible({ timeout })
    else await expect(page.locator('.cloud-machines,.cloud-empty').first()).toBeVisible({ timeout })
    await shot(key)
  }
  await page.goto(studio + '/studio/projects/' + doc.id)
  await expect(page.locator('#canvasWorkspace')).toBeVisible({ timeout })
  await page.locator('#canvasEmptyStart').click()
  const editor = page.locator('#canvasNodes [contenteditable=true]')
  await expect(editor).toBeFocused({ timeout })
  const line = 'Ninoid Studio ' + randomUUID().slice(0, 8)
  await page.keyboard.insertText(line)
  await editor.press('Escape')
  await expect(page.locator('#saveState')).toHaveAttribute('data-state', 'saved', { timeout })
  await page.reload()
  await expect(page.locator('#canvasNodes')).toContainText(line, { timeout })
  console.log('Studio persistent canvas')
  await shot('studio')
  // Keep both renderers open. Session checks must update the mounted canvas
  // after membership changes without a manual reload, including on Hub.
  const member = 'v1/spaces/' + space.id + '/members/' + user.id
  const peerURL = '/studio/projects/' + peerProject.id
  const observePresence = (target) => {
    const active = new Set()
    const state = { opened: false, url: '', active: () => active.size }
    target.on('websocket', (ws) => {
      if (!/\/api\/v1\/canvas-shares\/[^/]+\/presence\/stream$/.test(new URL(ws.url()).pathname))
        return
      state.opened = true
      state.url = ws.url()
      active.add(ws)
      ws.on('close', () => {
        active.delete(ws)
      })
    })
    return state
  }
  const primaryPresence = observePresence(page)
  const peerPresence = observePresence(second)
  await Promise.all([page.goto(studio + peerURL), second.goto(community + peerURL)])
  const surfaces = [page, second]
  const button = second.locator('#canvasEmptyStart')
  await Promise.all(
    surfaces.map((p) => expect(p.locator('#canvasEmptyStart')).toBeEnabled({ timeout })),
  )
  await expect
    .poll(() => primaryPresence.opened && primaryPresence.url.startsWith('wss://'), { timeout })
    .toBe(true)
  await expect
    .poll(() => peerPresence.opened && peerPresence.url.startsWith('wss://'), { timeout })
    .toBe(true)
  await expect(page.locator('.presence-count')).toHaveText('2', { timeout })
  await expect(second.locator('.presence-count')).toHaveText('2', { timeout })
  for (const role of ['viewer', 'editor']) {
    await call(page, member, { role }, 'PATCH')
    if (role === 'viewer') await expect(button).toBeDisabled({ timeout })
    else await expect(button).toBeEnabled({ timeout })
    await expect(button).toBeVisible({ timeout })
  }
  await expect.poll(() => peerPresence.active(), { timeout }).toBe(1)
  await Promise.all(surfaces.map((p) => p.locator('#canvasEmptyStart').click()))
  await Promise.all([
    page.keyboard.insertText('Studio Yjs A'),
    second.keyboard.insertText('Hub Yjs B'),
  ])
  await Promise.all(
    surfaces.map(async (p) => {
      await p.keyboard.press('Escape')
      const cards = p.locator('[data-canvas-node]')
      await expect(cards).toHaveCount(2, { timeout })
      await expect(p.locator('#canvasNodes')).toContainText('Studio Yjs A', { timeout })
      await expect(p.locator('#canvasNodes')).toContainText('Hub Yjs B', { timeout })
      await expect
        .poll(
          () =>
            cards.evaluateAll((nodes) => {
              const [a, b] = nodes.map((n) => n.getBoundingClientRect())
              return (
                a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top
              )
            }),
          { timeout },
        )
        .toBe(true)
    }),
  )
  const peerCard = second.locator('[data-canvas-node]').first()
  const peerBox = await peerCard.boundingBox()
  if (peerBox) {
    await peerCard.click()
    await second.mouse.move(
      peerBox.x + peerBox.width / 2 + 18,
      peerBox.y + peerBox.height / 2 + 10,
      { steps: 4 },
    )
  }
  await expect(page.locator('.presence-overlay .presence-outline')).toHaveCount(1, { timeout })
  await expect(page.locator('.presence-overlay')).toContainText('Editor', { timeout })
  await shot('collab-cursors')
  await call(page, member, undefined, 'DELETE', 204)
  await expect.poll(() => peerPresence.active(), { timeout: 10000 }).toBe(0)
  await expect(page.locator('.presence-count')).toHaveText('1', { timeout })
  await expect(second).toHaveURL(community + '/portfolio', { timeout })
  await expect(second.locator('#canvasWorkspace')).toHaveCount(0)
  await call(second, otherRoom, undefined, 'GET', 404)
  for (const suffix of ['bootstrap', 'session', 'kernel/packages', 'kernel/skills']) {
    await call(second, 'v1/studio/projects/' + peerProject.id + '/' + suffix, undefined, 'GET', 404)
  }
  await second.close()
  console.log(
    'Live permission changes, Yjs sync, WSS presence cursors and immediate exit on revocation',
  )
  const hubPage = await context.newPage()
  const hubEvents = observeSession(hubPage)
  await hubPage.goto(community + '/cloud?tab=chat&project=' + doc.id)
  await expect(hubPage.locator('.cloud-compose')).toBeVisible({ timeout })
  await expect.poll(hubEvents.connected, { timeout }).toBe(true)
  await call(page, 'auth/sign-out', {})
  await expect.poll(hubEvents.revoked, { timeout: 10000 }).toBe(true)
  assert.equal(await call(hubPage, 'v1/session'), null)
  console.log('Revoked Hub socket and session from Studio')
  await hubPage.close()
  await page.goto(community + '/')
  assert.equal(await call(page, 'v1/session'), null)
  await page.goto(api + '/community/')
  assert.equal(await call(page, 'v1/session'), null)
  await call(page, 'auth/sign-in/email', { email, password })
  assert.equal((await call(page, 'v1/me')).id, me.id)
  await call(page, 'auth/sign-out', {})
  assert.deepEqual(errors, [])
  console.log('Logout on all origins, password sign-in and revocation passed')
}
try {
  await run()
} catch (err) {
  await shot('failure').catch(() => {})
  throw err
} finally {
  await browser.close()
}
