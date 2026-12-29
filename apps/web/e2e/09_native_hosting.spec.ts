import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { client, isolatedStudio } from './isolated-studio'

test.skip(
  process.env.SHADOW_TEST_BOT !== '1' ||
    process.env.SHADOW_TEST_INTERACTIVE !== '1' ||
    !process.env.SHADOW_TEST_CREATIVE ||
    process.env.SHADOW_TEST_BROWSER !== '1',
  'Needs the local Studio site, a disposable leased host, OpenCode and the private model tunnel',
)
test.use({
  launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH },
  locale: 'zh-CN',
  deviceScaleFactor: 1,
  viewport: { width: 1440, height: 930 },
  trace: 'off',
})

type Bot = { id: string; name: string; state: string; online: boolean; revision: number }
type StudioBot = {
  projectId: string
  botId: string
  computerAccess: 'isolated' | 'workspace' | 'desktop'
  ready: boolean
}
type Control = {
  computers: Array<{
    id: string
    agentEnabled: boolean
    hosting: { ready: boolean; status: string; placement: string } | null
    runtime: { ready: boolean; status: string; desired: string; generation: number } | null
    studioBots: StudioBot[]
  }>
}
type Choice = {
  computerId: string
  provider: 'opencode' | 'codex' | 'claude'
  profile?: string
  version: string
  label: string
  revision: number
  activeBots: number
  computerAccess: boolean
}
const question = 'What is 347 plus 286? Reply with just the digits.'

const singleSlot = process.env.SHADOW_TEST_SINGLE_SLOT === '1'
const title = singleSlot
  ? 'One active and one queued Studio Bot share a computer and are revoked together'
  : 'The native Studio Bot supports multi-Bot per computer, studioBots UI, computerAccess modes, and revocation'
test(title, async ({ browser, page }, info) => {
  test.setTimeout(480_000)
  const { origin, password, close } = await isolatedStudio()
  const creator = await browser.newContext()
  const failures: string[] = []
  try {
    const owner = client(creator.request, origin)
    const member = client(page.request, origin)
    const emissions: string[] = []
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    )
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname
      if (request.method() === 'POST' || request.method() === 'PUT') emissions.push(path)
    })
    page.on('response', (r) => {
      if (r.status() >= 400 && r.status() !== 404)
        failures.push(r.status() + ' ' + new URL(r.url()).pathname)
    })
    page.on('pageerror', (e) => failures.push(e.message.slice(0, 120)))
    await owner('auth/sign-up/email', {
      name: 'River',
      email: randomUUID() + '@example.test',
      password: randomUUID(),
    })
    const space = await owner('v1/spaces', { name: 'Film Studio', slug: 'film-' + randomUUID() })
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
    const base = 'v1/studio/projects/' + project.id
    const targets = base + '/native/hosting-targets'
    const roster = async () => (await member<{ items: Bot[] }>(base + '/bots')).items
    const { user } = await member<{ user: { id: string } }>('auth/sign-in/email', {
      email: 'team@example.test',
      password,
    })
    const members = 'v1/spaces/' + space.id + '/members'
    const packages = base + '/kernel/packages'
    const agents = 'ninoid.agents'
    const installed = (
      await owner<{ items: { id: string; revision: number; installed: boolean }[] }>(packages)
    ).items.find((r) => r.id === agents)
    if (!installed?.installed) {
      const catalog = await owner<{ items: Array<{ id: string; digest: string }> }>(
        'v1/workbench/catalog',
      )
      const pin = catalog.items.find((r) => r.id === agents)
      if (!pin) throw Error('Missing official Bot plugin')
      await owner(packages + '/' + agents, {
        catalogDigest: pin.digest,
        expectedRevision: installed?.revision ?? 0,
      })
    }
    const machine = 'Storyboard ' + randomUUID().slice(0, 5)
    const { id } = await member(
      'cloud/computers',
      { name: machine, template: 'node' },
      { status: 201 },
    )
    const computer = async () =>
      (await member<Control>('cloud/computers')).computers.find((c) => c.id === id)
    const choices = async () => (await member<{ targets: Choice[] }>(targets)).targets
    // The Studio sidebar also has a cloud computer button. Enter the
    // execution picker explicitly and choose the tested provider by profile.
    const location = page.locator('fieldset.bot-inbox-tabs')
    const cloud = location.getByRole('button', { name: '云电脑', exact: true })
    const selectOpenCode = async () => {
      await cloud.click({ timeout: 13_000 })
      await page
        .locator('.bot-cloud-driver[data-profile]')
        .filter({ hasText: 'OpenCode' })
        .first()
        .click()
    }
    const studioBot = async (targetBotId: string) =>
      (await computer())?.studioBots.find(
        (b) => b.projectId === project.id && b.botId === targetBotId,
      )
    await test.step('Only the project editor owning the computer sees the live offer with 0152 fields', async () => {
      await member(targets, undefined, { status: 404 })
      await owner(members, { userId: user.id, role: 'editor' })
      expect(await owner(targets)).toEqual({ targets: [] })
      await expect.poll(choices, { timeout: 35_000 }).toContainEqual(
        expect.objectContaining({
          computerId: id,
          provider: 'opencode',
          version: '2.6.7',
          label: machine,
          activeBots: 0,
          computerAccess: false,
        }),
      )
      expect(await roster()).toHaveLength(0)
      const c = await computer()
      expect(c?.hosting).toBeNull()
      expect(c?.studioBots).toEqual([])
    })
    let botId = ''
    let secondBotId = ''
    let input!: {
      revision: number
      intent: string
      computerId: string
      computerAccess: 'isolated' | 'workspace' | 'desktop'
      bot: { name: string; body: string }
    }
    await test.step('Create Bot #1 (isolated default) via Studio Bot Setup Wizard and verify 0152 multi-Bot target persistence', async () => {
      const initialTarget = (await choices()).find(
        (c) => c.computerId === id && c.provider === 'opencode',
      )!
      await page.goto(origin + '/studio/projects/' + project.id)
      await expect(page.locator('#canvasWorkspace')).toBeVisible({ timeout: 40_000 })
      await page.locator('#agentsWorkspaceButton').click({ timeout: 22_000 })
      const name = page.getByLabel('名字', { exact: true })
      await name.fill('像素')
      await page.getByRole('button', { name: '下一步', exact: true }).click()
      await selectOpenCode()
      await expect(page.locator('.bot-cloud-host')).toContainText(machine)
      await expect(page.locator('.bot-cloud-host-meta')).toHaveCount(0)
      const driver = page.locator('.bot-cloud-driver[aria-checked=true], .bot-cloud-engine-badge')
      await expect(page.locator('.bot-cloud-host')).toHaveAttribute('data-computer-id', id)
      await expect(page.getByRole('radiogroup', { name: '访问范围' })).toHaveCount(0)
      await expect(driver).toHaveAttribute('title', /OpenCode.*2\.6\.7/)
      expect((await computer())?.hosting).toBeNull()
      await expect(cloud).toHaveAttribute('aria-pressed', 'true')
      await expect(page.getByRole('button', { name: '桌面端', exact: true })).toHaveAttribute(
        'aria-pressed',
        'false',
      )
      await page.mouse.move(5, 5)
      await page.screenshot({
        path: info.outputPath('studio-native-location.png'),
        animations: 'disabled',
      })
      const response = page.waitForResponse(
        (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/' + targets,
      )
      await page.getByRole('button', { name: '授权并创建', exact: true }).click()
      const created = await response
      expect(created.status(), 'native connection').toBe(200)
      input = created.request().postDataJSON()
      expect(input).toMatchObject({
        computerId: id,
        computerAccess: 'isolated',
        ...(initialTarget.profile ? { profile: initialTarget.profile } : {}),
      })
      const result = await created.json()
      botId = result.botId
      expect(result).toEqual({ botId: expect.stringMatching(/^agent-[0-9a-f]{32}$/) })
      expect(await member(targets, input)).toEqual(result)
      await member(targets, { ...input, revision: input.revision + 1 }, { status: 409 })
      await member(targets, { ...input, computerAccess: 'workspace' }, { status: 409 })
      await member(
        targets,
        { ...input, intent: randomUUID(), computerAccess: 'desktop' },
        { status: 409 },
      )
      await owner(targets, { ...input, intent: randomUUID() }, { status: 404 })
      await expect
        .poll(choices)
        .toContainEqual(
          expect.objectContaining({ computerId: id, activeBots: 1, computerAccess: false }),
        )
      expect(await roster()).toMatchObject([{ id: botId, name: '像素', state: 'registered' }])
      expect((await computer())?.agentEnabled).toBe(false)
      expect((await computer())?.hosting).toBeNull()
    })
    await test.step('Verify a reply from the Bot selected in the setup wizard', async () => {
      await expect.poll(async () => (await studioBot(botId))?.ready, { timeout: 110000 }).toBe(true)
      await expect
        .poll(async () => (await roster()).find((b) => b.id === botId)?.online, {
          timeout: 45_000,
        })
        .toBe(true)
      const models = base + '/bots/' + botId + '/models'
      await expect
        .poll(async () => await member(models))
        .toMatchObject({
          status: 'ready',
          connectorId: 'opencode',
          agent: 'OpenCode 2.6.7',
          machine,
          deviceOwner: false,
          models: [{ id: 'openai/gpt-5.4-mini' }],
          preferences: { model: 'openai/gpt-5.4-mini' },
        })
      expect(await owner(models)).toMatchObject({ machine: '', status: 'ready' })
      await member(models, { revision: 1, preferences: { model: 'openai/other' } }, { status: 409 })
      const panel = page.locator('.chat-surface:visible')
      const draft = panel.locator('.chat-message-editor')
      await expect(draft).toBeVisible({ timeout: 18000 })
      const messages = base + '/bots/' + botId + '/messages'
      const sent = page.waitForResponse(
        (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/' + messages,
        { timeout: 20000 },
      )
      await draft.fill(question)
      await panel.getByRole('button', { name: '发送消息', exact: true }).click()
      const receipt = await sent
      expect(receipt.ok(), 'native Bot send').toBe(true)
      const answer =
        process.env.SHADOW_TEST_OPENAI_SOCKET || process.env.SHADOW_TEST_DEEPSEEK === '1'
          ? '633'
          : 'STUDIO_OFFLINE_TRANSPORT'
      const expand = panel.getByRole('button', { name: '展开记录', exact: true })
      if (await expand.isVisible()) await expand.click({ timeout: 5000 })
      await expect(
        panel.getByText(answer, { exact: true }).filter({ visible: true }).first(),
      ).toBeVisible({ timeout: 110_000 })
      const history = JSON.stringify(await member(messages))
      expect(history).toContain(answer)
      expect(history).toContain(question)
      expect(history).not.toMatch(/agentToken|apiKey|modelBaseUrl/)
      await page.screenshot({ path: info.outputPath('studio-native-bot.png') })
      expect(emissions.filter((p) => p === '/api/' + messages)).toHaveLength(1)
      expect(
        emissions.filter(
          (p) => p.startsWith('/api/cloud/computers/') || p.endsWith('/native/bot-connections'),
        ),
      ).toEqual([])
      expect(failures).toEqual([])
    })
    await test.step('Host a second Studio Bot concurrently on the same computer and verify studioBots + busy guard', async () => {
      const target = (await choices()).find(
        (c) => c.computerId === id && c.provider === 'opencode',
      )!
      const second = await member<{ botId: string }>(targets, {
        intent: randomUUID(),
        computerId: id,
        revision: target.revision,
        ...(target.profile ? { profile: target.profile } : {}),
        computerAccess: 'isolated',
        bot: { name: '墨迹', body: 'cloud' },
      })
      secondBotId = second.botId
      expect(secondBotId).not.toBe(botId)
      await expect
        .poll(choices)
        .toContainEqual(expect.objectContaining({ computerId: id, activeBots: 2 }))
      await expect
        .poll(async () => (await studioBot(botId))?.ready, {
          timeout: 110_000,
          intervals: [400, 1000, 2000],
        })
        .toBe(true)
      if (!singleSlot)
        await expect
          .poll(async () => (await studioBot(secondBotId))?.ready, {
            timeout: 110_000,
            intervals: [400, 1000, 2000],
          })
          .toBe(true)
      const current = await computer()
      expect(current?.hosting).toBeNull()
      expect(current?.studioBots).toHaveLength(2)
      expect(current?.studioBots).toEqual(
        expect.arrayContaining([
          { projectId: project.id, botId, computerAccess: 'isolated', ready: true },
          {
            projectId: project.id,
            botId: secondBotId,
            computerAccess: 'isolated',
            ready: !singleSlot,
          },
        ]),
      )
      await member(
        'cloud/computers/' + id + '/actions',
        { action: 'destroy', generation: current?.runtime?.generation ?? 0 },
        { status: 409 },
      )
      const hubPage = await page.context().newPage()
      try {
        await hubPage.route('**/*', (route) =>
          new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
        )
        await hubPage.goto(origin + '/community/cloud?tab=computers')
        const row = hubPage.locator('.cloud-machine').filter({ hasText: machine })
        await expect(row).toBeVisible({ timeout: 20_000 })
        await expect(row.locator('.cloud-machine-bots')).toBeVisible()
        await row.locator('.cloud-machine-manage').click()
        await hubPage.locator('.computer-detail-tabs').getByText('Bots', { exact: false }).click()
        await expect(hubPage.locator('.computer-bots-list')).toContainText('像素')
        await expect(hubPage.locator('.computer-bots-list')).toContainText('墨迹')
        await hubPage.screenshot({ path: info.outputPath('hub-multibot-computer.png') })
      } finally {
        await hubPage.close()
      }
    })
    await test.step('Removing the granting member revokes all Studio Bots on the computer', async () => {
      await owner(members + '/' + user.id, undefined, { method: 'DELETE', status: 204 })
      await member(targets, undefined, { status: 404 })
      await expect
        .poll(async () => (await computer())?.studioBots ?? [], { timeout: 60000 })
        .toEqual([])
      expect((await computer())?.hosting).toBeNull()
      await owner(members, { userId: user.id, role: 'editor' })
      await expect.poll(choices).toMatchObject([{ computerId: id, activeBots: 0 }])
      await member(targets, input, { status: 409 })
    })
    if (singleSlot) return
    await test.step('Provision workstation, grant desktop computerAccess via Wizard UI, auto-wake workstation and verify revocation', async () => {
      await member('cloud/computers/' + id + '/runtime', {}, { method: 'PUT', status: 201 })
      await expect
        .poll(async () => (await computer())?.runtime?.ready, {
          timeout: 75_000,
          intervals: [500, 1000, 2000],
        })
        .toBe(true)
      const running = await computer()
      const sleepRes = await page.request.post(origin + '/api/cloud/computers/' + id + '/actions', {
        headers: { origin },
        data: { action: 'sleep', generation: running!.runtime!.generation },
      })
      expect(sleepRes.status()).toBe(202)
      await expect
        .poll(async () => (await computer())?.runtime?.status, {
          timeout: 60_000,
          intervals: [500, 1000, 2000],
        })
        .toBe('stopped')
      await expect.poll(choices, { timeout: 20_000 }).toContainEqual(
        expect.objectContaining({
          computerId: id,
          activeBots: 0,
          computerAccess: true,
        }),
      )
      const desktopProject = await owner(
        'v1/studio/projects',
        {
          name: 'Desktop Bot Studio',
          spaceId: space.id,
          clientId: randomUUID(),
          config: { workspacePreset: 'canvas' },
        },
        { status: 201 },
      )
      const desktopPackages = 'v1/studio/projects/' + desktopProject.id + '/kernel/packages'
      const desktopInstalled = (
        await owner<{ items: { id: string; revision: number; installed: boolean }[] }>(
          desktopPackages,
        )
      ).items.find((r) => r.id === agents)
      if (!desktopInstalled?.installed) {
        const catalog = await owner<{ items: Array<{ id: string; digest: string }> }>(
          'v1/workbench/catalog',
        )
        const pin = catalog.items.find((r) => r.id === agents)!
        await owner(desktopPackages + '/' + agents, {
          catalogDigest: pin.digest,
          expectedRevision: desktopInstalled?.revision ?? 0,
        })
      }
      const desktopTargets = 'v1/studio/projects/' + desktopProject.id + '/native/hosting-targets'
      await page.goto(origin + '/studio/projects/' + desktopProject.id)
      await expect(page.locator('#canvasWorkspace')).toBeVisible({ timeout: 40_000 })
      await page.locator('#agentsWorkspaceButton').click({ timeout: 22_000 })
      await page.getByLabel('名字', { exact: true }).fill('画师')
      await page.getByRole('button', { name: '下一步', exact: true }).click()
      await selectOpenCode()
      const accessSelect = page.getByRole('radiogroup', { name: '访问范围' })
      await expect(accessSelect.locator('[data-access=isolated]')).toHaveAttribute(
        'aria-checked',
        'true',
      )
      await accessSelect.locator('[data-access=desktop]').click()
      await expect(page.locator('.bot-cloud-note[data-private=true]')).toContainText(
        '不会共享给其他成员',
      )
      await page.mouse.move(5, 5)
      await page.screenshot({
        path: info.outputPath('studio-native-access-desktop.png'),
        animations: 'disabled',
      })
      const createdPromise = page.waitForResponse(
        (r) =>
          r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/' + desktopTargets,
      )
      await page.getByRole('button', { name: '授权并创建', exact: true }).click()
      const createdRes = await createdPromise
      expect(createdRes.status()).toBe(200)
      expect(createdRes.request().postDataJSON().computerAccess).toBe('desktop')
      const desktopBot = (await createdRes.json()) as { botId: string }

      await expect
        .poll(
          async () =>
            (await computer())?.studioBots.find(
              (b) => b.projectId === desktopProject.id && b.botId === desktopBot.botId,
            )?.ready,
          { timeout: 110_000, intervals: [400, 1000, 2000] },
        )
        .toBe(true)
      await expect
        .poll(async () => (await computer())?.runtime?.ready, {
          timeout: 90_000,
          intervals: [500, 1000, 2000],
        })
        .toBe(true)
      const current = await computer()
      expect(current?.studioBots).toEqual([
        {
          projectId: desktopProject.id,
          botId: desktopBot.botId,
          computerAccess: 'desktop',
          ready: true,
        },
      ])
      const hubPage = await page.context().newPage()
      try {
        await hubPage.route('**/*', (route) =>
          new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
        )
        await hubPage.goto(origin + '/community/cloud?tab=computers')
        const row = hubPage.locator('.cloud-machine').filter({ hasText: machine })
        await expect(row.locator('.cloud-machine-bots')).toBeVisible({ timeout: 20_000 })
        await hubPage.screenshot({ path: info.outputPath('hub-computer-desktop-bot.png') })
      } finally {
        await hubPage.close()
      }
      await owner(members + '/' + user.id, undefined, { method: 'DELETE', status: 204 })
      await expect
        .poll(async () => (await computer())?.studioBots ?? [], { timeout: 60000 })
        .toEqual([])
    })
  } catch (error) {
    if (failures.length) console.warn('Native Studio failures', failures.slice(-6))
    if (!page.isClosed())
      await page.screenshot({ path: info.outputPath('native-failed.png') }).catch(() => {})
    throw error
  } finally {
    await page.close().catch(() => {})
    await Promise.all([creator.close(), close()])
  }
})
