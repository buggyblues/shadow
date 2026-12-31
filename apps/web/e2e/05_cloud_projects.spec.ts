import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, test } from '@playwright/test'

test.skip(
  process.env.SHADOW_TEST_BROWSER !== '1',
  'Requires isolated cloud test DB, RustFS and Docker images',
)
test.use({
  launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH },
  trace: 'off',
  locale: 'zh-CN',
  deviceScaleFactor: 1,
})
test('creates a project from the IM shell, shares edits with a sandbox and publishes while the computer sleeps', async ({
  page,
}, info) => {
  const child = spawn('node_modules/.bin/tsx', ['__tests__/fixtures/project-session.ts'], {
    cwd: resolve('../server'),
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const closed = once(child, 'close')
  const output = createInterface({ input: child.stdout })
  try {
    const [line] = await Promise.race([
      once(output, 'line'),
      closed.then(() => {
        throw Error('Fixture stopped before ready')
      }),
    ])
    const { origin, token } = JSON.parse(line) as { origin: string; token: string }
    await page.addInitScript(
      ({ origin, token }) => {
        if (location.origin !== origin) return
        localStorage.setItem('shadow-lang', 'zh-CN')
        localStorage.setItem('accessToken', token)
        localStorage.setItem('refreshToken', 'test')
      },
      { origin, token },
    )
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    )
    page.on('response', (response) => {
      const path = new URL(response.url()).pathname
      if (path.startsWith('/api/cloud/') && response.status() >= 400)
        console.warn(response.status(), path)
    })
    await page.goto(origin + '/app/computers', { waitUntil: 'domcontentloaded' })
    const fatal = page.getByRole('button', { name: 'Show Error' })
    await page.getByRole('heading', { name: '云项目' }).or(fatal).first().waitFor()
    if (await fatal.isVisible()) {
      await fatal.click()
      throw Error((await page.locator('body').innerText()).slice(0, 320))
    }
    const main = page
      .locator('main')
      .filter({ has: page.getByRole('heading', { name: '云项目' }) })
      .last()
    const click = (name: string | RegExp) =>
      main.getByRole('button', { name, exact: typeof name === 'string' }).click()
    await expect(main.getByText('静态网站', { exact: true })).toBeVisible()
    await page.screenshot({ path: info.outputPath('templates.png') })
    await click(/静态网站/)
    await main.getByPlaceholder('项目名称').fill('Orbit')
    await click('创建并打开')
    await expect(page).toHaveURL(/project=/)
    await expect(main.getByText('已连接', { exact: true })).toBeVisible({ timeout: 25000 })
    await main.locator('.xterm-screen').click()
    await page.keyboard.type('echo shared > proof.txt')
    await page.keyboard.press('Enter')
    await expect(main.getByText(/v2$/).first()).toBeVisible({ timeout: 20000 })
    await page.screenshot({ path: info.outputPath('computer.png') })
    await click('远程桌面')
    await expect(main.getByText('已连接', { exact: true }).last()).toBeVisible()
    await click('沙盒')
    await main
      .locator('textarea:visible')
      .fill("import fs from 'node:fs'; console.log(fs.readFileSync('proof.txt','utf8'))")
    await click('运行')
    await click('日志')
    await expect(main.locator('pre').filter({ hasText: 'shared' })).toBeVisible()
    await click('发布应用')
    await click(/发布 v2/)
    await click(/确认公开 v2/)
    await expect(main.getByText(/运行中 v2/)).toBeVisible({ timeout: 25000 })
    await click('云电脑')
    await click('休眠')
    await expect(main.getByText('已休眠')).toBeVisible()
    await page.setViewportSize({ width: 390, height: 844 })
    await click('发布应用')
    await expect(main.getByText(/运行中 v2/)).toBeVisible()
    expect(await main.evaluate((e) => e.scrollWidth <= e.clientWidth + 1)).toBe(true)
    await page.screenshot({ path: info.outputPath('small.png') })
    // No external models in the browser test. Exercise offline queue, persistence and revocation.
    await click('Agent')
    await main.getByPlaceholder('想让 Agent 在这个项目里做什么？').fill('检查 proof.txt')
    await click('发送')
    await expect(main.getByText('检查 proof.txt', { exact: true })).toBeVisible()
    await click('自动化与群聊')
    await main.getByPlaceholder('每次触发时让 Agent 做什么？').fill('定时检查')
    await click('添加触发器')
    await expect(main.getByText('定时检查', { exact: true })).toBeVisible()
    await click('暂停')
    await expect(main.getByText('已暂停', { exact: true })).toBeVisible()
    await page.reload()
    await click('Agent')
    await expect(main.getByText('检查 proof.txt', { exact: true })).toBeVisible()
    await click('取消任务')
    await expect(main.getByText('已取消', { exact: true })).toBeVisible()
    await click('自动化与群聊')
    await expect(main.getByText('已暂停', { exact: true })).toBeVisible()
    expect(await main.evaluate((e) => e.scrollWidth <= e.clientWidth + 1)).toBe(true)
    await page.screenshot({ path: info.outputPath('agent.png') })
    const archive = process.env.SHADOW_TEST_STUDIO_ARCHIVE
    if (archive) {
      // Exercise the actual archived entrypoint inside an opaque, cookie-free
      // sandbox. Only the selected-card and draft host ports are test doubles.
      const bundle = execFileSync('unzip', ['-p', resolve(archive), 'web/view.mjs'], {
        encoding: 'utf8',
      })
      const plugin = await page.context().newPage()
      const failures: string[] = []
      try {
        await plugin.setViewportSize({ width: 390, height: 710 })
        await plugin.route('**/*', async (route) => {
          const request = route.request(),
            url = new URL(request.url())
          if (url.origin === 'https://studio-fixture.test') {
            await route.fulfill({
              contentType: 'text/html',
              body: '<style>body{margin:0}iframe{border:0;width:100%;height:100%}</style><iframe sandbox="allow-scripts"></iframe>',
            })
            return
          }
          if (
            url.origin !== 'https://api.ninoid.com' ||
            !url.pathname.startsWith('/api/cloud/applications/') ||
            request.headers().cookie
          ) {
            failures.push(url.pathname)
            return route.abort()
          }
          const response = await route.fetch({ url: origin + url.pathname, maxRedirects: 0 })
          return route.fulfill({ response })
        })
        await plugin.goto('https://studio-fixture.test')
        await plugin.locator('iframe').evaluate((iframe, code) => {
          const bytes = new TextEncoder().encode(code)
          const src = btoa(Array.from(bytes, (c) => String.fromCharCode(c)).join(''))
          ;(iframe as HTMLIFrameElement).srcdoc =
            '<main></main><script type="module">import view from "data:text/javascript;base64,' +
            src +
            '";view.activate({ui:{locale:{current:"zh-CN"},mount:{root:document.querySelector("main")}},runtime:{own(){},signal:new AbortController().signal},canvas:{selection:{get:async()=>[{title:"Orbit 01"}]}},agents:{composer:{insertDraft:async()=>{}}}})</script>'
        }, bundle)
        const frame = plugin.frameLocator('iframe')
        await frame.getByRole('button', { name: '开始配对' }).click()
        const link = new URL(await frame.getByLabel('配对链接').inputValue())
        expect(link.searchParams.get('application')).toMatch(/^[a-f0-9]{64}$/)
        expect(link.search).not.toContain('application_')
        await page.goto(origin + link.pathname + link.search)
        const approve = main.getByRole('button', { name: '授权一小时' })
        await expect(approve).toBeDisabled()
        await main.getByRole('checkbox', { name: /核对配对码/ }).check()
        await approve.click()
        await expect(main.getByText(/回到 Studio/)).toBeVisible()
        await frame.getByRole('button', { name: '加入选中卡片的标题' }).click()
        await expect(frame.getByRole('textbox')).toHaveValue('Orbit 01')
        await frame.getByRole('button', { name: '发送' }).click()
        await expect(frame.getByText('排队中', { exact: true })).toBeVisible()
        await expect(main.getByText('Orbit 01', { exact: true })).toBeVisible({ timeout: 14000 })
        await plugin.screenshot({ path: info.outputPath('studio.png') })
        await frame.getByRole('button', { name: '取消任务' }).click()
        await expect(frame.getByText('已取消', { exact: true })).toBeVisible()
        await main.getByRole('button', { name: '撤销授权' }).click()
        await expect(frame.getByText(/已过期或被撤销/)).toBeVisible({ timeout: 16000 })
        expect(failures).toEqual([])
      } finally {
        await plugin.close()
      }
    }
  } finally {
    child.stdin.end()
    output.close()
    await closed
  }
})
