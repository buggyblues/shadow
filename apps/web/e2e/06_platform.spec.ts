import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { type Browser, expect, test } from '@playwright/test'
import { io } from 'socket.io-client'

test.skip(
  !process.env.SHADOW_TEST_CREATIVE || process.env.SHADOW_TEST_BROWSER !== '1',
  'Isolated PostgreSQL, RustFS, Caddy and the Shadow creative service required',
)
test.use({
  launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH },
  trace: 'off',
  locale: 'zh-CN',
  deviceScaleFactor: 1,
})

// The website serves a real guest library. Native actions belong only to the
// installed client exercised by 08_desktop_services.
async function browserEntry(browser: Browser, origin: string) {
  const page = await browser.newPage({ locale: 'zh-CN' })
  try {
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    )
    // Verify the real gateway's first response, before the client can replace it.
    const headers = { 'accept-encoding': 'gzip', 'x-ninoid-site': 'root' }
    const document = await page.request.get(origin + '/community/templates', { headers })
    expect(document.status()).toBe(200)
    expect(document.headers()['content-encoding']).toBe('gzip')
    expect(document.headers()['cache-control']).toContain('no-store')
    const firstPaint = await document.text()
    expect(firstPaint).toContain('ninoid-hub-data')
    expect(firstPaint).toContain('class="template-grid"')
    expect(firstPaint).toContain('href="/community/cloud"')
    const stylesheet = /href="(\/community\/assets\/hub\/[^"]+\.css)"/.exec(firstPaint)
    expect(stylesheet).toBeTruthy()
    const resource = await page.request.get(origin + stylesheet![1], { headers })
    expect(resource.status()).toBe(200)
    expect(resource.headers()['cache-control']).toContain('immutable')
    expect(resource.headers()['content-type']).toContain('text/css')
    if ((await resource.body()).length > 1024)
      expect(resource.headers()['content-encoding']).toBe('gzip')
    const initial = await page.goto(origin + '/community/portfolio')
    expect(initial?.ok()).toBe(true)
    await expect(page.locator('#library')).toBeVisible()
    await expect(page.locator('#community-auth')).toHaveCount(0)
    await expect(page.locator('article[data-location=local]')).toHaveCount(0)
    const login = await page.goto(origin + '/community/sign-in')
    expect(await login?.text()).toContain('ninoid-hub-data')
    const card = page.locator('.launch-login')
    const art = card.locator('.ninoid-invitation')
    const local = page.locator('button.c-auth-local')
    await expect(art).toBeVisible({ timeout: 20000 })
    await expect(art).toContainText('Nino Is Never Over')
    await expect(page.locator('.launch-brand .ninoid-wordmark')).toHaveCSS('mask-image', /wordmark/)
    await expect(local).toHaveCount(0)
    for (const [width, height] of [
      [1390, 900],
      [900, 540],
      [390, 844],
      [320, 600],
    ] as const) {
      await page.setViewportSize({ width, height })
      const box = (await card.boundingBox())!
      expect(box.width).toBeLessThanOrEqual(width)
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      )
      // Compact windows give the form priority over the illustration.
      if (width <= 760 && height <= 740) await expect(art).toBeHidden()
      else
        expect((await art.boundingBox())!.height).toBeGreaterThanOrEqual(width <= 760 ? 120 : 200)
      await expect(local).toHaveCount(0)
      await expect(card.locator('input[type=email]')).toBeVisible()
      if (width >= 900) expect(box.y + box.height).toBeLessThanOrEqual(height)
      if (width === 1390) {
        expect(box.width).toBe(944)
        expect(box.height).toBeGreaterThanOrEqual(520)
        const toggle = card.locator('.c-auth-switch button')
        await toggle.click()
        await expect(card.locator('input[autocomplete="new-password"]')).toBeVisible()
        await expect(card.locator('.launch-form h1')).toHaveText(/注册/)
        await expect(card.locator('button[type="submit"]')).toBeInViewport()
        await expect(local).toHaveCount(0)
        await toggle.click()
      }
    }
    const language = page.locator('.launch-language')
    const email = card.locator('input[type=email]')
    await email.fill('local@example.test')
    await language.click()
    await page.keyboard.press('Escape')
    await expect(language).toBeFocused()
    await language.click()
    await page.locator('[role=menuitemradio][lang=ja]').click()
    await expect(email).toHaveValue('local@example.test')
    await expect(page.locator('html')).toHaveAttribute('lang', 'ja')
    await expect(local).toHaveCount(0)
  } finally {
    await page.close()
  }
}

test('one account opens Studio, publishes, reads the catalog, receives notifications and revokes browser and CLI sessions', async ({
  browser,
  page,
}, info) => {
  const teamPassword = randomUUID()
  const storagePassword = randomUUID()
  const child = spawn('node_modules/.bin/tsx', ['__tests__/fixtures/platform-session.ts'], {
    cwd: resolve('../server'),
    env: {
      ...process.env,
      SHADOW_TEST_TEAM_PASSWORD: teamPassword,
      SHADOW_TEST_STORAGE_PASSWORD: storagePassword,
    },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const closed = child && once(child, 'close')
  let origin = ''
  let socket: ReturnType<typeof io> | undefined
  try {
    if (child)
      for await (const line of createInterface({ input: child.stdout })) {
        if (line.startsWith('PLATFORM ')) {
          origin = line.slice(9)
          break
        }
      }
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw Error('Expected an isolated site')
    await test.step('Browser serves guest projects and login without any local device authority', () =>
      browserEntry(browser, origin))
    const email = randomUUID() + '@example.test',
      password = randomUUID()
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    )
    page.on('pageerror', (error) => console.error(error.message.slice(0, 180)))
    page.on('response', (r) => {
      if (r.status() >= 400) console.log('HTTP', r.status(), new URL(r.url()).pathname)
    })
    await page.goto(origin + '/community/sign-in?returnTo=/community/portfolio')
    const language = page.locator('.launch-language')
    const choices = page.locator('.launch-languages [role="menuitemradio"]')
    await expect(page.locator('.launch-brand')).toHaveAttribute('href', '/community/portfolio')
    await expect(page.locator('.ninoid-wordmark')).toHaveCSS('mask-image', /wordmark.*svg/)
    await expect(page.locator('.ninoid-invitation')).toBeVisible()
    expect(
      await page
        .locator('.ninoid-invitation > div')
        .evaluate((element) => getComputedStyle(element, '::before').backgroundImage),
    ).toMatch(/invitation.*webp/)
    await language.click()
    await expect(choices).toHaveCount(6)
    await choices.filter({ hasText: 'English' }).first().click()
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
    await expect(page.locator('input[type=password]')).toHaveAccessibleName('Password')
    await page.screenshot({ path: info.outputPath('login.png') })
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
    await language.click()
    await choices.last().click()
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
    await page.setViewportSize({ width: 390, height: 844 })
    await page.locator('.c-auth-switch button').first().click()
    await expect(page.locator('input[autocomplete="new-password"]')).toBeInViewport()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
    await page.screenshot({ path: info.outputPath('compact-registration.png') })
    await page.setViewportSize({ width: 1440, height: 930 })
    const form = page.locator('form').filter({ has: page.locator('input[type=password]') })
    await form.locator('input').first().fill('Willow')
    await form.locator('input[type=email]').fill(email)
    await form.locator('input[type=password]').fill(password)
    await form.locator('button[type=submit]').click()
    await expect(page).toHaveURL(origin + '/community/portfolio')
    const api = async (
      path: string,
      data?: object,
      method = data ? 'POST' : 'GET',
      headers: Record<string, string> = {},
      status = 200,
    ) => {
      const response = await page.request.fetch(origin + '/api/' + path, {
        method,
        data,
        headers: { origin, ...headers },
      })
      if (response.status() !== status)
        throw Error(
          path +
            ' expected ' +
            status +
            ' received ' +
            response.status() +
            ': ' +
            (await response.text()).slice(0, 220),
        )
      return status === 204 ? null : response.json()
    }
    const account = await api('v1/session')
    expect(account.user.name).toBe('Willow')
    expect((await api('auth/me')).id).toBe(account.user.id)
    expect(
      await page.evaluate(() => [
        localStorage.getItem('accessToken'),
        localStorage.getItem('refreshToken'),
      ]),
    ).toEqual([null, null])
    const session = (await page.context().cookies()).find(
      (c) => c.name === 'shadow-session-token-local',
    )!
    expect(session.httpOnly).toBeTruthy()
    const cookie = session.name + '=' + session.value
    socket = io(origin, {
      autoConnect: false,
      reconnection: false,
      transports: ['websocket'],
      extraHeaders: { Origin: origin, Cookie: cookie },
      timeout: 5000,
    })
    const connected = new Promise<void>((done, fail) => {
      socket!.once('connect', done).once('connect_error', fail)
    })
    socket.connect()
    await connected
    const space = await api('v1/spaces', { name: 'Animation', slug: 'team-' + randomUUID() })
    const project = await api(
      'v1/studio/projects',
      {
        name: 'Willow',
        spaceId: space.id,
        clientId: randomUUID(),
        config: { workspacePreset: 'canvas' },
      },
      'POST',
      {},
      201,
    )
    expect(project.ownerId).toBe(account.user.id)
    const base = 'v1/studio/projects/' + project.id
    const bootstrap = await api(base + '/bootstrap')
    expect(bootstrap.actor.id).toBe(account.user.id)
    const verifyDesktop = (revoked = false) =>
      execFileSync(process.execPath, [resolve('../../apps/cloud/testing/desktop-session.mjs')], {
        cwd: process.env.SHADOW_TEST_CREATIVE,
        timeout: 20000,
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
        input: JSON.stringify({
          actor: account.user.id,
          project: project.id,
          origin,
          cookie,
          revoked,
        }),
      })
    verifyDesktop()
    const other = await page.context().browser()!.newContext({ locale: 'zh-CN' })
    try {
      const team = async (
        path: string,
        body?: object,
        method = body ? 'POST' : 'GET',
        status = 200,
      ) => {
        const res = await other.request.fetch(origin + '/api/' + path, {
          data: body,
          method,
          headers: { origin, 'Idempotency-Key': randomUUID() },
        })
        if (res.status() !== status)
          throw Error(
            'Team ' + path + ' returned ' + res.status() + ' ' + (await res.text()).slice(0, 160),
          )
        return status === 204 ? null : res.json()
      }
      const { user } = await team('auth/sign-in/email', {
        email: 'team@example.test',
        password: teamPassword,
      })
      const route = 'v1/project-services/' + project.id
      const room = route + '/channels/general/messages'
      await team(room, undefined, 'GET', 404)
      await api('v1/spaces/' + space.id + '/members', { userId: user.id, role: 'editor' })
      expect((await team(base + '/bootstrap')).actor.id).toBe(user.id)
      const notices = 'v1/notification-center'
      const initial = await api(notices + '?limit=0')
      expect(initial.items).toEqual([])
      expect(initial.watermark).toBeNull()
      const noticed = new Promise<unknown[]>((done) =>
        socket!.once('notification:changed', (...payload: unknown[]) => done(payload)),
      )
      const changed = new Promise<unknown[]>((done) =>
        socket!.once('project:changed', (...payload: unknown[]) => done(payload)),
      )
      const msg = {
        clientId: randomUUID(),
        content: 'The storyboard is ready',
        mentionUserIds: [account.user.id],
      }
      const posted = await team(room, msg)
      expect(posted.authorId).toBe(user.id)
      expect(await noticed).toEqual([])
      expect(await changed).toEqual([])
      expect((await team(room, msg)).id).toBe(posted.id)
      await team(room, { ...msg, content: 'Different content' }, 'POST', 409)
      expect((await api(room)).items).toEqual([posted])
      expect((await api('v1/project-services')).items[0].unread).toBe(1)
      expect(await api(route + '/channels/general/read', { through: posted.id }, 'PUT')).toEqual({
        changed: 1,
      })
      const afterRead = await api(notices)
      expect(afterRead.unreadCount).toBe(initial.unreadCount + 1)
      expect(afterRead.items[0]).toMatchObject({
        source: 'project',
        kind: 'project.mention',
        read: false,
        target: { projectId: project.id, messageId: posted.id },
      })
      const cloudUrl = origin + '/community/cloud?tab=chat&project=' + project.id
      const calls: string[] = []
      page.on('request', (req) => calls.push(new URL(req.url()).pathname))
      await page.goto(cloudUrl)
      await expect(page.locator('.cloud-lines')).toContainText(msg.content)
      await expect(page.locator('[data-channel-id=general]')).toHaveAttribute(
        'aria-current',
        'page',
      )
      await page.locator('.channel-members').click()
      await expect(page.locator('.chat-member-row')).toHaveCount(2)
      await page.locator('.chat-member-sidebar-head button').click()
      const updated = await team(room, { clientId: randomUUID(), content: 'Second frame approved' })
      await expect(page.locator('.cloud-lines')).toContainText(updated.content, { timeout: 7000 })
      const text = '镜头二调整完成，准备发布。'
      await page.locator('.cloud-compose textarea').fill(text)
      await page.locator('.cloud-search').fill('unrelated project')
      await expect(page.locator('.cloud-no-results')).toBeVisible()
      await expect(page.locator('.channel-heading')).toContainText('Willow')
      await expect(page.locator('.cloud-compose textarea')).toHaveValue(text)
      await page.locator('.cloud-search').clear()
      await expect(page.locator('.cloud-list a[aria-current]')).toContainText('Willow')
      await page.locator('.channel-caption').getByRole('button', { name: '新建频道' }).click()
      const settings = page.locator('#chat-channel-settings')
      await settings.locator('input').fill('Shots')
      await settings.locator('textarea').fill('Camera and lighting')
      await settings.locator('button[type=submit]').click()
      await expect(page.locator('.channel-heading')).toContainText('Camera and lighting')
      const channel = new URL(page.url()).searchParams.get('channel')
      expect(channel).toBeTruthy()
      const shots = route + '/channels/' + channel + '/messages'
      await expect(page.locator('.cloud-compose textarea')).toHaveValue('')
      await page.locator('.cloud-compose textarea').fill('Shot 04')
      await page.locator('[data-channel-id=general]').click()
      await expect(page.locator('.cloud-compose textarea')).toHaveValue(text)
      await page.locator('.cloud-compose button[type=submit]').click()
      await expect(page.locator('.cloud-lines')).toContainText(text)
      await expect.poll(async () => (await team(room)).items.at(-1).content).toBe(text)
      const shot = await team(shots, { clientId: randomUUID(), content: 'Camera is ready' })
      const shotChannel = page.locator('[data-channel-id="' + channel + '"]')
      await expect(shotChannel.locator('.cloud-badge')).toHaveText('1')
      await expect(page.locator('.cloud-lines')).not.toContainText(shot.content)
      await page.screenshot({ path: info.outputPath('chat.png') })
      await page.setViewportSize({ width: 390, height: 844 })
      await expect(page.locator('.cloud-compose')).toBeInViewport()
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        390,
      )
      await page.screenshot({ path: info.outputPath('compact.png') })
      await page.locator('.channel-header .chat-toggle').click()
      await shotChannel.click()
      await expect(page.locator('.cloud-compose textarea')).toHaveValue('Shot 04')
      await expect(page.locator('.cloud-lines')).toContainText(shot.content)
      await expect(shotChannel.locator('.cloud-badge')).toHaveCount(0)
      await page.locator('.cloud-compose button[type=submit]').click()
      await expect(page.locator('.cloud-lines')).toContainText('Shot 04')
      await expect.poll(async () => (await team(shots)).items.at(-1).content).toBe('Shot 04')
      await page.goto(cloudUrl + '&channel=' + channel + '&message=' + shot.id)
      await expect(page.locator('[data-highlight=true]')).toContainText(shot.content)
      await page.setViewportSize({ width: 1440, height: 930 })
      const bell = page.locator('.hub-bell')
      await expect(bell).toHaveAttribute('data-unread', String(afterRead.unreadCount))
      const current = page.url()
      await bell.click()
      const notice = page.locator('[data-notice="' + afterRead.items[0].id + '"]')
      await expect(notice).toContainText(msg.content)
      await notice.locator('.hub-read-one').click()
      await expect(notice).toHaveAttribute('data-read', 'true')
      await expect(bell).toHaveAttribute('data-unread', String(initial.unreadCount))
      await expect(page).toHaveURL(current)
      await page.keyboard.press('Escape')
      await expect(bell).toBeFocused()
      for (const key of ['plugins', 'skills', 'computers']) {
        await page.locator('.cloud-tabs a[href*="tab=' + key + '"]').click()
        await expect(page).toHaveURL(new RegExp('tab=' + key))
        if (key === 'plugins' || key === 'skills') {
          await expect(page.locator('.c-plugin-list li').first()).toBeVisible()
          const count = await page.locator('.c-plugin-list li').count()
          expect(count).toBeGreaterThan(1)
          expect(count).toBeLessThanOrEqual(key === 'skills' ? 60 : 200)
        }
        if (key === 'computers') {
          await expect(page.locator('.pc-empty')).toBeVisible()
          expect(calls).toContain('/api/v1/me/permissions')
          expect(calls).toContain('/api/cloud/computers')
        }
        await page.screenshot({ path: info.outputPath(key + '.png') })
      }
      const machine = await team(
        'cloud/computers',
        { name: 'Private machine', template: 'node' },
        'POST',
        201,
      )
      await team(route + '/computer', { computerId: machine.id }, 'PUT')
      expect((await team('v1/project-services')).items[0].computerId).toBe(machine.id)
      expect((await api('v1/project-services')).items[0].computerId).toBeNull()
      await api(route + '/computer', { computerId: machine.id }, 'PUT', {}, 404)
      const memberPage = await other.newPage()
      await memberPage.goto(cloudUrl.replace('tab=chat', 'tab=computers'))
      const card = memberPage.locator('.pc-card').filter({ hasText: 'Private machine' })
      await expect(card).toBeVisible()
      await expect(card.getByRole('button', { name: '查看文件' })).toBeVisible()
      await expect(card.getByRole('button', { name: /启动/ })).toHaveCount(0)
      await memberPage.screenshot({ path: info.outputPath('machine.png') })
      await card.locator('.pc-info').click()
      const detail = memberPage.getByRole('region', { name: 'Private machine' })
      await expect(detail.locator('.pc-hero')).toContainText('Private machine')
      await detail.locator('.pc-back').click()
      await expect(card).toBeVisible()
      await memberPage.goto(cloudUrl)
      await expect(memberPage.locator('.cloud-lines')).toContainText(text)
      await api('v1/spaces/' + space.id + '/members/' + user.id, undefined, 'DELETE', {}, 204)
      await memberPage.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
      await expect(memberPage.locator('.cloud-panel .cloud-empty')).toBeVisible()
      await expect(memberPage.locator('.cloud-lines')).toHaveCount(0)
      await team(room, undefined, 'GET', 404)
      await team(room, { ...msg, clientId: randomUUID() }, 'POST', 404)
      await team(base + '/bootstrap', undefined, 'GET', 404)
      expect((await team('v1/project-services')).items).toEqual([])
      expect((await team('cloud/computers')).computers).toHaveLength(1)
      // Limit each real page to one project, so two records exercise a cursor.
      // No response or membership data is mocked.
      await api(
        'v1/studio/projects',
        { name: 'Private draft', clientId: randomUUID() },
        'POST',
        {},
        201,
      )
      const cursors: (string | null)[] = []
      await page.route('**/api/v1/project-services?*', (request) => {
        const url = new URL(request.request().url())
        expect(url.origin).toBe(origin)
        cursors.push(url.searchParams.get('after'))
        url.searchParams.set('limit', '1')
        return request.continue({ url: url.href })
      })
      await page.goto(cloudUrl)
      await expect(page.locator('.cloud-lines')).toContainText('Shot 04')
      await page.locator('[data-channel-id=general]').click()
      await expect(page.locator('.cloud-lines')).toContainText(text)
      expect(cursors.filter(Boolean)).toEqual([])
      await page.locator('.cloud-compose textarea').fill('Not sent')
      await page.locator('.cloud-list .cloud-pager button').last().click()
      await expect(page.locator('.cloud-list .cloud-pager button').first()).toBeEnabled()
      expect(cursors.filter(Boolean)).toHaveLength(1)
      await expect(page.locator('.cloud-compose textarea')).toHaveValue('Not sent')
      await expect(page.locator('.channel-heading')).toContainText('Willow')
      await page.locator('.cloud-search').fill('Private')
      await expect(page.locator('.cloud-pager')).toHaveCount(0)
      await page.locator('.cloud-list nav a').filter({ hasText: 'Private draft' }).click()
      await expect(page.locator('.channel-heading')).toContainText('Private draft')
      await expect(page.locator('.cloud-compose textarea')).toHaveValue('')
    } finally {
      await other.close()
    }
    const storage = await page.context().browser()!.newContext({ locale: 'zh-CN' })
    try {
      const result = await storage.request.post(origin + '/api/auth/sign-in/email', {
        data: { email: 'storage@example.test', password: storagePassword },
        headers: { origin },
      })
      expect(result.ok()).toBe(true)
      const privatePage = await storage.newPage()
      const resources: string[] = []
      privatePage.on('request', (request) => resources.push(new URL(request.url()).pathname))
      await privatePage.goto(origin + '/community/cloud?tab=computers')
      await expect(privatePage.locator('.pc-empty')).toBeVisible()
      await privatePage.locator('.cloud-tabs a[href*="tab=workspaces"]').click()
      await expect(privatePage.locator('.cloud-quota')).toBeVisible()
      await privatePage.locator('.cloud-machines form input').fill('Studio files')
      await privatePage.locator('.cloud-machines form button').click()
      await expect(privatePage.locator('.cloud-machine')).toContainText('Studio files')
      expect(resources).toContain('/api/cloud/sandbox-workspaces/quota/usage')
      expect(resources).toContain('/api/cloud/computers')
      expect(resources).not.toContain('/api/v1/project-services')
      await privatePage.screenshot({ path: info.outputPath('private-workspace.png') })
    } finally {
      await storage.close()
    }
    const catalog = await api('v1/workbench/catalog')
    expect(catalog.items.some((p: { id: string }) => p.id === 'ninoid.agents')).toBeTruthy()
    expect(catalog.items.some((p: { id: string }) => p.id.startsWith('ninoid.skill-'))).toBeTruthy()
    expect((await api('v1/studio/project-templates')).items.length).toBeGreaterThan(0)
    const note = await api('v1/notes', {
      title: 'Willow',
      body: 'A new animation',
      visibility: 'public',
    })
    await api('v1/notes/' + note.id + '/publish', undefined, 'POST', {
      'if-match': JSON.stringify(String(note.revision)),
    })
    expect((await api('v1/notes/' + note.id)).title).toBe('Willow')
    const cli = await api('v1/cli-tokens', { scope: 'canvas:read', ttl: 300 }, 'POST', {}, 201)
    const auth = { authorization: 'Bearer ' + cli.token }
    await api('v1/studio/projects', undefined, 'GET', auth)
    await page.goto(origin + '/studio/projects/' + project.id)
    await expect(page).toHaveURL(new RegExp('/studio/projects/' + project.id))
    await expect(page.locator('body')).toContainText('Willow', { timeout: 30000 })
    await expect(page.locator('#canvasWorkspace')).toBeVisible()
    await page.locator('#canvasEmptyStart').click()
    const editor = page.locator('#canvasNodes [contenteditable=true]')
    await expect(editor).toBeFocused()
    const line = '共享云端项目 · 第一幕'
    await page.keyboard.insertText(line)
    await editor.press('Escape')
    await expect(page.locator('#saveState')).toHaveAttribute('data-state', 'saved')
    await page.reload()
    await expect(page.locator('#canvasNodes')).toContainText(line)
    await page.screenshot({ path: info.outputPath('shared-studio.png') })
    const disconnected = new Promise<void>((done) => socket!.once('disconnect', () => done()))
    await api('auth/sign-out', {})
    await disconnected
    expect(await api('v1/session')).toBeNull()
    await api('v1/studio/projects', undefined, 'GET', auth, 401)
    await api(base + '/bootstrap', undefined, 'GET', { cookie }, 401)
    verifyDesktop(true)
    const reopened = await page.context().newPage()
    try {
      await reopened.goto(origin + '/studio/projects/' + project.id)
      await expect(reopened).toHaveURL(/\/community\/sign-in\?/)
    } finally {
      await reopened.close()
    }
  } finally {
    socket?.close()
    if (!page.isClosed())
      await page.screenshot({ path: info.outputPath('account.png') }).catch(() => {})
    child?.stdin.end()
    if (closed) await closed
  }
})
