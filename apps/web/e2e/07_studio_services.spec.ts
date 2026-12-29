import { randomUUID } from 'node:crypto'
import { expect, type Page, test } from '@playwright/test'
import { client, isolatedStudio } from './isolated-studio'

test.skip(
  !process.env.SHADOW_TEST_CREATIVE || process.env.SHADOW_TEST_BROWSER !== '1',
  'Requires the isolated Shadow account, Studio, Caddy, PostgreSQL and RustFS fixture',
)
test.use({
  launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH },
  locale: 'zh-CN',
  deviceScaleFactor: 1,
  viewport: { width: 1440, height: 930 },
  actionTimeout: 20_000,
  trace: 'off',
})

const services = ['community', 'messages', 'computer'] as const
type Service = (typeof services)[number]
type Installation = {
  id: string
  installed: boolean
  disabled?: boolean
  revision: number
  digest: string
}
type Inbox = {
  unreadCount: number
  items: Array<{ id: string; read: boolean; target: { messageId?: string; channelId?: string } }>
}

function launcher(page: Page, name: Service) {
  return page.locator(`button[data-workspace="ninoid.${name}.home"]`)
}

function content(page: Page, name: Service | 'notifications') {
  return page.frameLocator(`iframe[data-ninoid-service="${name}"]`)
}

// Use the reviewed archive digest and the real project installation ledger, including
// the case where the selected preset already installed a release.
async function installServices(owner: ReturnType<typeof client>, packages: string) {
  const catalog = await owner<{ items: { id: string; digest: string }[] }>('v1/workbench/catalog')
  const current = await owner<{ items: Installation[] }>(packages)
  for (const name of services) {
    const id = 'ninoid.' + name
    const release = catalog.items.find((item) => item.id === id)
    if (!release) throw Error('Missing official package ' + id)
    const row = current.items.find((item) => item.id === id)
    if (!row?.installed)
      await owner(packages + '/' + id, {
        expectedRevision: row?.revision ?? 0,
        catalogDigest: release.digest,
      })
  }
  const { items } = await owner<{ items: Installation[] }>(packages)
  for (const name of services) {
    const id = 'ninoid.' + name
    const row = items.find((item) => item.id === id)
    expect(row).toMatchObject({
      installed: true,
      digest: catalog.items.find((p) => p.id === id)?.digest,
    })
    expect(row?.disabled).toBeFalsy()
  }
}

test('Studio mounts real Hub plugins, routes notifications to a project channel and respects revocation', async ({
  browser,
  page,
}, info) => {
  test.setTimeout(process.env.SHADOW_TEST_INTERACTIVE === '1' ? 380_000 : 220_000)
  const { origin, password, close } = await isolatedStudio()
  const creator = await browser.newContext({ locale: 'zh-CN' })
  try {
    const errors: string[] = []
    const cloudWrites: string[] = []
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname
      if (path.startsWith('/api/cloud/') && !['GET', 'HEAD', 'OPTIONS'].includes(request.method()))
        cloudWrites.push(request.method() + ' ' + path)
    })
    page.on('pageerror', (error) => errors.push(error.message.slice(0, 160)))
    page.on('response', (response) => {
      if (response.status() >= 500)
        errors.push(response.status() + ' ' + new URL(response.url()).pathname)
    })
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    )
    const owner = client(creator.request, origin)
    const member = client(page.request, origin)
    await owner('auth/sign-up/email', {
      name: 'River',
      email: randomUUID() + '@example.test',
      password: randomUUID(),
    })
    const space = await owner('v1/spaces', { name: 'Film studio', slug: 'test-' + randomUUID() })
    const project = await owner(
      'v1/studio/projects',
      {
        name: 'Storyboards',
        spaceId: space.id,
        clientId: randomUUID(),
        config: { workspacePreset: 'canvas' },
      },
      { status: 201 },
    )
    const packages = 'v1/studio/projects/' + project.id + '/kernel/packages'
    const url = origin + '/studio/projects/' + project.id
    const channels = 'v1/project-services/' + project.id + '/channels'
    const members = 'v1/spaces/' + space.id + '/members'
    const inbox = 'v1/notification-center'
    await test.step('Require a session before mounting any account surface', async () => {
      await page.goto(url)
      await expect(page).toHaveURL(/\/community\/sign-in\?/)
      await expect(page.locator('iframe[data-ninoid-service]')).toHaveCount(0)
    })
    const { user } = await member<{ user: { id: string } }>('auth/sign-in/email', {
      email: 'team@example.test',
      password,
    })
    await member(channels, undefined, { status: 404 })
    await owner(members, { userId: user.id, role: 'editor' })
    const channel = await owner(channels, { name: 'Lighting' })
    const room = channels + '/' + channel.id + '/messages'
    const title = 'Sunrise ' + randomUUID().slice(0, 6)
    const note = await owner<{ id: string; revision: number }>('v1/notes', {
      title,
      body: 'Reflections on the river',
      visibility: 'public',
    })
    await owner('v1/notes/' + note.id + '/publish', undefined, {
      method: 'POST',
      revision: note.revision,
    })
    const machine = 'Render ' + randomUUID().slice(0, 6)
    await member('cloud/computers', { name: machine, template: 'node' }, { status: 201 })
    await test.step('Open the signed-in cloud project with its official installations', async () => {
      await installServices(owner, packages)
      await page.goto(url)
      await expect(page.locator('#canvasWorkspace')).toBeVisible({ timeout: 40_000 })
      for (const name of services)
        await expect(launcher(page, name)).toBeVisible({ timeout: 30_000 })
      await expect(page.locator('#studioNotifications')).toHaveCount(1)
      await expect(page.locator('iframe[data-ninoid-service="messages"]')).toHaveCount(0)
    })

    await test.step('Read a real community note without navigating away from the canvas project', async () => {
      const entry = launcher(page, 'community')
      const label = await entry.getAttribute('aria-label')
      if (!label) throw Error('Community launcher has no accessible label')
      await entry.press('Control+k')
      const palette = page.locator('dialog.studio-command-palette')
      await palette.getByRole('combobox').fill(label)
      await palette.getByRole('option').filter({ hasText: label }).first().click()
      const hub = content(page, 'community')
      await expect(hub.locator('#community-main.studio-community')).toBeVisible()
      await expect(hub.locator('.hub-bell')).toHaveCount(0)
      await hub.locator('.c-note-card h2 a').filter({ hasText: title }).click()
      await expect(hub.locator('.c-note-detail h1')).toHaveText(title)
      expect(new URL(page.url()).pathname).toBe(new URL(url).pathname)
      await page.screenshot({ path: info.outputPath('studio-community.png') })
    })

    await test.step('Show the signed-in member’s private computer, never start an execution', async () => {
      await launcher(page, 'computer').click()
      const computer = content(page, 'computer')
      await expect(computer.locator('.pc-card').filter({ hasText: machine })).toBeVisible()
      await expect(computer.locator('.hub-bell')).toHaveCount(0)
      expect(cloudWrites).toEqual([])
      await page.screenshot({ path: info.outputPath('studio-computer.png') })
    })

    if (process.env.SHADOW_TEST_INTERACTIVE === '1')
      await test.step('Start only on demand, use the terminal and control the remote browser on the same computer', async () => {
        const computer = content(page, 'computer')
        const row = computer.locator('.pc-card').filter({ hasText: machine })
        await row.getByRole('button', { name: '启动 ' + machine, exact: true }).click()
        const open = row.locator('.studio-computer-open')
        await expect(open).toBeVisible({ timeout: 65000 })
        expect(cloudWrites.filter((path) => path.endsWith('/access'))).toHaveLength(0)
        await open.getByRole('button', { name: '终端 ' + machine, exact: true }).click()
        const term = computer.locator('.computer-channel[data-mode=terminal]')
        const desktop = computer.locator('.computer-channel[data-mode=desktop]')
        await expect(term.locator('.computer-caption')).toBeVisible({ timeout: 24000 })
        const input = term.locator('.xterm-helper-textarea')
        await input.focus()
        const doc = `<!doctype html><meta charset="utf-8"><title>Studio · /work</title>
        <body style="background:#15d9aa;color:white;font:24px system-ui;padding:40px">
        <span>/work/studio.html</span>
        <script>
          document.onclick=()=>{document.body.style.background='#bc49ea'}
          document.onkeydown=e=>{if(e.key==='x')document.body.style.background='#145bad'}
        </script>`
        const encoded = Buffer.from(doc).toString('base64')
        await page.keyboard.type(
          'printf %s ' + encoded + ' | base64 -d > /work/studio.html && browser /work/studio.html',
        )
        await page.keyboard.press('Enter')
        const tools = computer.locator('.computer-session-tools')
        await tools.getByText('桌面', { exact: true }).click()
        await expect(desktop.locator('.computer-caption')).toBeVisible({ timeout: 25000 })
        const screen = desktop.locator('canvas')
        // Sample the actual noVNC framebuffer, then send a real pointer event.
        const shade = () =>
          screen.evaluate((node: HTMLCanvasElement) => {
            const ctx = node.getContext('2d')
            if (!ctx) return 'pending'
            const [r = 0, g = 0, b = 0] = ctx.getImageData(
              Math.floor(node.width / 2),
              Math.floor(node.height / 2),
              1,
              1,
            ).data
            if (g > 170 && r < 80 && b > 110) return 'idle'
            if (r > 145 && g < 110 && b > 180) return 'clicked'
            if (r < 60 && g > 55 && g < 130 && b > 140) return 'typed'
            return 'pending'
          })
        await expect.poll(shade, { timeout: 38000 }).toBe('idle')
        await screen.click({ delay: 90 })
        await expect.poll(shade, { timeout: 12000 }).toBe('clicked')
        await page.keyboard.press('x')
        await expect.poll(shade, { timeout: 12000 }).toBe('typed')
        await page.screenshot({ path: info.outputPath('studio-remote.png') })
        await tools.getByText('终端', { exact: true }).click()
        await expect(term.locator('.computer-caption')).toBeVisible()
        expect(cloudWrites.filter((path) => path.endsWith('/access'))).toHaveLength(2)
        await tools.getByRole('button', { name: '断开连接并返回列表' }).click()
        await expect(computer.locator('.computer-session')).toHaveCount(0)
        await open.getByRole('button', { name: '桌面 ' + machine, exact: true }).click()
        await expect(desktop.locator('.computer-caption')).toBeVisible({ timeout: 25000 })
        expect(cloudWrites.filter((path) => path.endsWith('/access'))).toHaveLength(3)
        await tools.getByRole('button', { name: '断开连接并返回列表' }).click()
        await row.locator('.cloud-machine-manage').click()
        await computer.getByRole('button', { name: '休眠', exact: true }).click()
        await expect(computer.locator('.computer-status-chip')).toHaveAttribute(
          'data-state',
          'sleeping',
          { timeout: 60000 },
        )
        await computer.locator('.computer-detail-header button').first().click()
        await expect(row).toHaveAttribute('data-state', 'sleeping', { timeout: 60000 })
        await expect(open).toHaveCount(0)
      })

    await test.step('Receive an account notification and open the exact message in another channel', async () => {
      const bell = page.locator('#studioNotifications')
      const before = await member<Inbox>(inbox)
      const message = {
        clientId: randomUUID(),
        content: 'The new lights are ready',
        mentionUserIds: [user.id],
      }
      const posted = await owner(room, message)
      await expect(bell).toHaveAttribute('data-unread', String(before.unreadCount + 1))
      const notice = (await member<Inbox>(inbox)).items.find(
        (item) => item.target.messageId === posted.id,
      )
      if (!notice) throw Error('Missing mention notification')
      expect(notice.target.channelId).toBe(channel.id)
      await bell.click()
      const center = content(page, 'notifications')
      const row = center.locator(`[data-notice="${notice.id}"]`)
      await expect(row).toContainText(message.content)
      await page.screenshot({ path: info.outputPath('studio-notifications.png') })
      await row.locator('.hub-read-one').click()
      await expect(row).toHaveAttribute('data-read', 'true')
      expect((await member<Inbox>(inbox)).unreadCount).toBe(before.unreadCount)
      if (!before.unreadCount) await expect(bell).not.toHaveAttribute('data-unread', /.+/)
      expect(
        (await member<{ items: { id: string; unread: number }[] }>(channels)).items.find(
          (item) => item.id === channel.id,
        )?.unread,
      ).toBe(1)
      await row.locator('.hub-notice-link').click()
      await expect(page.locator('#studioNotificationCenter')).toBeHidden()
      const chat = content(page, 'messages')
      await expect(
        chat.locator(`[data-message-id="${posted.id}"][data-highlight=true]`),
      ).toContainText(message.content)
      await expect(chat.locator('.cloud-compose textarea')).toBeVisible()
      await chat.locator('.cloud-compose textarea').fill('Ready for the first take')
      await chat.locator('.cloud-compose button[type=submit]').click()
      await expect(chat.locator('.cloud-lines')).toContainText('Ready for the first take')
      await expect
        .poll(
          async () => (await owner<{ items: { content: string }[] }>(room)).items.at(-1)?.content,
        )
        .toBe('Ready for the first take')
      expect(new URL(page.url()).pathname).toBe(new URL(url).pathname)
      await page.screenshot({ path: info.outputPath('studio-messages.png') })
      // Keep the existing conversation mounted, then return to the exact
      // same mention. A deep link is an action even when its ID is unchanged.
      await chat.locator('.cloud-compose textarea').fill('Draft for Lighting')
      await chat.locator('.channel-header .chat-toggle').click()
      await chat.locator('[data-channel-id="general"]').click()
      await expect(chat.locator('.cloud-compose textarea')).toHaveValue('')
      await chat.locator('.cloud-compose textarea').fill('Draft for general')
      await bell.click()
      await row.locator('.hub-notice-link').click()
      await expect(page.locator('#studioNotificationCenter')).toBeHidden()
      await expect(chat.locator('.channel-heading h2')).toContainText('Lighting')
      await expect(chat.locator('.cloud-compose textarea')).toHaveValue('Draft for Lighting')
      await expect(chat.locator('[data-highlight=true]')).toContainText(message.content)
      await chat.locator('.channel-header .chat-toggle').click()
      await chat.locator('[data-channel-id="general"]').click()
      await expect(chat.locator('.cloud-compose textarea')).toHaveValue('Draft for general')
      await expect(page.locator('iframe[data-ninoid-service="notifications"]')).toHaveCount(1)
      await expect(page.locator('iframe[data-ninoid-service="messages"]')).toHaveCount(1)
    })

    await test.step('Send message attachments, reveal canvas reference, and exercise search, pin and thread', async () => {
      await page.locator('#studioPageTabs [role="tab"]').first().click()
      await expect(page.locator('#canvasEmptyStart')).toBeVisible({ timeout: 15_000 })
      await page.locator('#canvasEmptyStart').click()
      const editor = page.locator('#canvasNodes [contenteditable=true]')
      await expect(editor).toBeFocused()
      await page.keyboard.insertText('场景参考 · 镜头A')
      await editor.press('Escape')
      await expect(page.locator('#saveState')).toHaveAttribute('data-state', 'saved')
      const card = page.locator('[data-canvas-node]').first()
      const nodeId = await card.getAttribute('data-canvas-node')
      const pageId = new URL(page.url()).searchParams.get('sequence')
      if (!nodeId || !pageId) throw Error('Missing canvas page or node ID for reference reveal')
      await page.locator('#canvasStage').click({ position: { x: 240, y: 140 } })
      await expect(card).not.toBeFocused()

      const chat = content(page, 'messages')
      if (!(await page.locator('iframe[data-ninoid-service="messages"]').isVisible()))
        await launcher(page, 'messages').click()
      await chat.locator('.cloud-compose textarea').fill('')
      await chat.locator('input[type="file"]').setInputFiles({
        name: 'storyboard-notes.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('Scene 1 lighting cues\n'),
      })
      await expect(chat.locator('.chat-chips')).toContainText('storyboard-notes.txt')
      await chat.getByRole('button', { name: '引用画布', exact: true }).click()
      const refDialog = chat.locator('#chat-link-canvas')
      await expect(refDialog).toBeVisible()
      await refDialog
        .locator('input')
        .fill(
          `${origin}/studio/projects/${project.id}?sequence=${encodeURIComponent(pageId)}&focusNode=${encodeURIComponent(nodeId)}`,
        )
      await refDialog.locator('button[type="submit"]').click()
      await expect(refDialog).toBeHidden()
      await expect(chat.locator('.chat-chips')).toContainText('定位到画布节点')
      await chat.locator('.cloud-compose textarea').fill('附上分镜脚本并定位节点')
      await chat.locator('.cloud-compose button[type="submit"]').click()

      const richLine = chat.locator('.cloud-line').filter({ hasText: '附上分镜脚本并定位节点' })
      await expect(richLine).toBeVisible({ timeout: 15_000 })
      const attachment = richLine.locator('.chat-file')
      await expect(attachment).toContainText('storyboard-notes.txt')
      const downloadResponse = page.waitForResponse(
        (res) =>
          res.request().method() === 'GET' &&
          new URL(res.url()).pathname.includes('/attachments/') &&
          res.status() === 200,
      )
      await attachment.click()
      await downloadResponse
      await expect(chat.locator('.chat-preview-body')).toContainText('Scene 1 lighting cues')
      await page.keyboard.press('Escape')
      await expect(chat.locator('.chat-preview-backdrop')).toHaveCount(0)

      await richLine.getByRole('button', { name: '定位到画布节点' }).click()
      await expect(page.locator(`[data-canvas-node="${nodeId}"]`)).toBeFocused({ timeout: 10_000 })

      await richLine.hover()
      await richLine.locator('.chat-line-menu').click()
      await chat.getByRole('menuitem', { name: '置顶到频道' }).click()
      await expect(richLine.locator('.cloud-author svg').first()).toBeVisible()
      await chat.locator('.channel-pins').click()
      const results = chat.locator('.chat-results-drawer')
      await expect(results.locator('.chat-hits')).toContainText('附上分镜脚本并定位节点')
      await results.locator('.chat-results-head button').click()
      await expect(results).toBeHidden()

      await chat.locator('.channel-search').click()
      await expect(results).toBeVisible()
      await results.locator('input[type="search"]').fill('分镜脚本')
      await expect(results.locator('.chat-hits')).toContainText('storyboard-notes.txt')
      await results.locator('.chat-hit').first().click()
      await expect(results).toBeHidden()
      await expect(richLine).toHaveAttribute('data-highlight', 'true')

      await richLine.hover()
      await richLine.getByRole('button', { name: '回复', exact: true }).click()
      await expect(chat.locator('.chat-reply-banner')).toContainText('回复')
      await chat.locator('.cloud-compose textarea').fill('已核对附件与节点')
      await chat.locator('.cloud-compose button[type="submit"]').click()
      await expect(chat.locator('.cloud-lines')).toContainText('已核对附件与节点')
      await expect(chat.locator('.chat-thread-link')).toContainText('1 条回复')
      await chat.locator('.chat-thread-link').click()
      const thread = chat.locator('.chat-thread-drawer')
      await expect(thread).toContainText('附上分镜脚本并定位节点')
      await expect(thread).toContainText('已核对附件与节点')
      await page.screenshot({ path: info.outputPath('studio-messages-thread.png') })
      await thread.locator('.chat-thread-drawer-head button').click()
      await expect(thread).toBeHidden()
    })

    await test.step('Disabling one plugin leaves the global bell and other plugins intact', async () => {
      const computer = (await owner<{ items: Installation[] }>(packages)).items.find(
        (row) => row.id === 'ninoid.computer',
      )
      if (!computer) throw Error('Computer installation vanished')
      const path = packages + '/' + computer.id + '/changes'
      const plan = await owner<{ planId: string }>(path, {
        phase: 'preview',
        expectedRevision: computer.revision,
        target: { kind: 'disable' },
      })
      await owner(path, { phase: 'apply', planId: plan.planId, operationId: randomUUID() })
      await page.reload()
      await expect(launcher(page, 'messages')).toBeVisible({ timeout: 30_000 })
      await expect(launcher(page, 'computer')).toHaveCount(0)
      await expect(page.locator('iframe[data-ninoid-service="computer"]')).toHaveCount(0)
      await expect(page.locator('#studioNotifications')).toBeVisible()
      expect(errors).toEqual([])
    })

    await test.step('Revocation removes message content and denies subsequent reads', async () => {
      const frame = page.locator('iframe[data-ninoid-service="messages"]')
      if (!(await frame.isVisible())) await launcher(page, 'messages').click()
      const chat = content(page, 'messages')
      await expect(chat.locator('.cloud-compose textarea')).toBeVisible()
      await owner(members + '/' + user.id, undefined, { method: 'DELETE', status: 204 })
      await member(room, undefined, { status: 404 })
      // The project itself may be closed by Studio before the channel refresh runs.
      await frame.evaluateAll((frames) => {
        for (const iframe of frames)
          (iframe as HTMLIFrameElement).contentDocument?.dispatchEvent(
            new Event('visibilitychange'),
          )
      })
      await expect
        .poll(() =>
          frame.evaluateAll((frames) =>
            frames.some(
              (iframe) =>
                !!(iframe as HTMLIFrameElement).contentDocument?.querySelector(
                  '.cloud-compose, .cloud-lines',
                ),
            ),
          ),
        )
        .toBe(false)
    })
  } catch (error) {
    if (!page.isClosed())
      await page.screenshot({ path: info.outputPath('studio-failed.png') }).catch(() => {})
    throw error
  } finally {
    await page.close().catch(() => {})
    await Promise.all([creator.close(), close()])
  }
})

test('Two authenticated Studio contexts edit concurrently with live presence cursors and immediate revocation disconnect', async ({
  browser,
  page,
}, info) => {
  test.setTimeout(220_000)
  const { origin, password, close } = await isolatedStudio()
  const creator = await browser.newContext({
    locale: 'zh-CN',
    viewport: { width: 1440, height: 930 },
  })
  const ownerPage = await creator.newPage()
  const errors: string[] = []
  try {
    for (const target of [page, ownerPage]) {
      await target.route('**/*', (route) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
      )
      target.on('pageerror', (error) => errors.push(error.message.slice(0, 160)))
      target.on('response', (response) => {
        if (response.status() >= 500)
          errors.push(response.status() + ' ' + new URL(response.url()).pathname)
      })
    }
    const owner = client(creator.request, origin)
    const member = client(page.request, origin)
    await owner('auth/sign-up/email', {
      name: 'River',
      email: randomUUID() + '@example.test',
      password: randomUUID(),
    })
    const { user } = await member<{ user: { id: string } }>('auth/sign-in/email', {
      email: 'team@example.test',
      password,
    })
    const space = await owner('v1/spaces', {
      name: 'Collab studio',
      slug: 'collab-' + randomUUID(),
    })
    await owner('v1/spaces/' + space.id + '/members', { userId: user.id, role: 'editor' })
    const project = await owner(
      'v1/studio/projects',
      {
        name: 'Shared Canvas',
        spaceId: space.id,
        clientId: randomUUID(),
        config: { workspacePreset: 'canvas' },
      },
      { status: 201 },
    )
    const projectUrl = origin + '/studio/projects/' + project.id

    const trackPresenceSocket = (target: Page) => {
      const state = { opened: false, closed: false, url: '' }
      target.on('websocket', (ws) => {
        if (!/\/api\/v1\/canvas-shares\/[^/]+\/presence\/stream$/.test(new URL(ws.url()).pathname))
          return
        state.opened = true
        state.url = ws.url()
        ws.on('close', () => {
          state.closed = true
        })
      })
      return state
    }
    const ownerSocket = trackPresenceSocket(ownerPage)
    const memberSocket = trackPresenceSocket(page)

    await Promise.all([ownerPage.goto(projectUrl), page.goto(projectUrl)])
    await Promise.all([
      expect(ownerPage.locator('#canvasWorkspace')).toBeVisible({ timeout: 40_000 }),
      expect(page.locator('#canvasWorkspace')).toBeVisible({ timeout: 40_000 }),
    ])
    await expect.poll(() => ownerSocket.opened, { timeout: 20_000 }).toBe(true)
    await expect.poll(() => memberSocket.opened, { timeout: 20_000 }).toBe(true)
    await expect(ownerPage.locator('.presence-count')).toHaveText('2', { timeout: 20_000 })
    await expect(page.locator('.presence-count')).toHaveText('2', { timeout: 20_000 })

    // Concurrent Yjs node creation and editing across both contexts.
    await Promise.all([
      ownerPage.locator('#canvasEmptyStart').click(),
      page.locator('#canvasEmptyStart').click(),
    ])
    await Promise.all([
      ownerPage.keyboard.insertText('导演分镜 · A'),
      page.keyboard.insertText('美术设定 · B'),
    ])
    await Promise.all([ownerPage.keyboard.press('Escape'), page.keyboard.press('Escape')])
    for (const target of [ownerPage, page]) {
      await expect(target.locator('[data-canvas-node]')).toHaveCount(2, { timeout: 20_000 })
      await expect(target.locator('#canvasNodes')).toContainText('导演分镜 · A', {
        timeout: 20_000,
      })
      await expect(target.locator('#canvasNodes')).toContainText('美术设定 · B', {
        timeout: 20_000,
      })
    }

    // Presence cursor and selection outline visibility across both peers.
    const ownerNode = ownerPage.locator('[data-canvas-node]').first()
    const box = (await ownerNode.boundingBox())!
    await ownerNode.click()
    await ownerPage.mouse.move(box.x + box.width / 2 + 24, box.y + box.height / 2 + 12, {
      steps: 4,
    })
    await expect(page.locator('.presence-overlay .presence-outline')).toHaveCount(1, {
      timeout: 15_000,
    })
    await expect(page.locator('.presence-overlay')).toContainText('River', { timeout: 15_000 })
    await page.screenshot({ path: info.outputPath('studio-collab-cursors.png') })

    // Immediate WebSocket disconnect and canvas exit on member revocation.
    await owner('v1/spaces/' + space.id + '/members/' + user.id, undefined, {
      method: 'DELETE',
      status: 204,
    })
    await expect.poll(() => memberSocket.closed, { timeout: 10_000 }).toBe(true)
    await expect(ownerPage.locator('.presence-count')).toHaveText('1', { timeout: 15_000 })
    await expect(ownerPage.locator('.presence-overlay .presence-pointer')).toHaveCount(0, {
      timeout: 15_000,
    })
    await expect(page).toHaveURL(/\/community\/portfolio/, { timeout: 20_000 })
    await expect(page.locator('#canvasWorkspace')).toHaveCount(0)
    expect(errors).toEqual([])
  } catch (error) {
    if (!page.isClosed())
      await page.screenshot({ path: info.outputPath('collab-failed.png') }).catch(() => {})
    throw error
  } finally {
    await ownerPage.close().catch(() => {})
    await page.close().catch(() => {})
    await Promise.all([creator.close(), close()])
  }
})
