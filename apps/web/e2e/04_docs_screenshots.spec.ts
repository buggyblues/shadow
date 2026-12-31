import fs from 'node:fs/promises'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { loginWithStoredTokens } from './auth-helpers'

type UserCredentials = {
  email: string
  password: string
  displayName: string
}

type CapturePlan = {
  kind: 'home' | 'channel' | 'file' | 'builtin'
  screenshot: string
  fileName?: string
  previewText?: string
  builtinKey?: string
}

type DocsScenarioSession = {
  key?: string
  label?: string
  origin: string
  owner: UserCredentials
  server: {
    id: string
    slug: string
    name: string
  }
  channels: Record<
    string,
    {
      id: string
      name: string
      type?: string
    }
  >
  capture?: CapturePlan
}

type DocsScreenshotSession = DocsScenarioSession & {
  scenarios?: DocsScenarioSession[]
}

const repoRoot = process.cwd().endsWith(path.join('apps', 'web'))
  ? path.resolve(process.cwd(), '../..')
  : process.cwd()

function resolveRepoPath(value: string | undefined, fallback: string) {
  if (!value) return fallback
  return path.isAbsolute(value) ? value : path.resolve(repoRoot, value)
}

const sessionPath = resolveRepoPath(
  process.env.E2E_SESSION_PATH,
  path.resolve(repoRoot, '.tmp/e2e/docs-screenshot-session.json'),
)
const screenshotDir = resolveRepoPath(
  process.env.E2E_SCREENSHOT_DIR,
  path.resolve(repoRoot, 'docs/e2e/screenshots'),
)
const screenshotViewport = { width: 1600, height: 1000 }
const minimumRetinaScale = 2

async function readSession(): Promise<DocsScreenshotSession> {
  const raw = await fs.readFile(sessionPath, 'utf8')
  return JSON.parse(raw) as DocsScreenshotSession
}

async function ensureScreenshotDir() {
  await fs.mkdir(screenshotDir, { recursive: true })
}

async function settleProductPage(page: import('@playwright/test').Page) {
  await page.waitForLoadState('domcontentloaded')
  await page.waitForLoadState('networkidle').catch(() => undefined)
  await page.waitForTimeout(1400)
  await expect(page.locator('body')).toBeVisible()
}

async function capture(page: import('@playwright/test').Page, name: string) {
  await settleProductPage(page)
  const outputPath = path.join(screenshotDir, name)
  await page.screenshot({
    path: outputPath,
    fullPage: false,
    scale: 'device',
  })
  const buffer = await fs.readFile(outputPath)
  const width = buffer.readUInt32BE(16)
  const height = buffer.readUInt32BE(20)

  expect(width).toBeGreaterThanOrEqual(screenshotViewport.width * minimumRetinaScale)
  expect(height).toBeGreaterThanOrEqual(screenshotViewport.height * minimumRetinaScale)
}

function scenarioCapture(scenario: DocsScenarioSession): CapturePlan {
  return scenario.capture ?? { kind: 'home', screenshot: 'docs-im-home.png' }
}

async function captureScenario(
  page: import('@playwright/test').Page,
  scenario: DocsScenarioSession,
) {
  const plan = scenarioCapture(scenario)
  await page.setViewportSize(screenshotViewport)
  await page.addInitScript(() => {
    localStorage.setItem('shadow-lang', 'en')
  })
  const space = encodeURIComponent(scenario.server.slug)
  const link = new URL('/app/spaces/' + space, scenario.origin)
  const channel = scenario.channels.briefing ?? scenario.channels.general
  if (plan.kind === 'builtin' && plan.builtinKey) link.searchParams.set('builtin', plan.builtinKey)
  if (plan.kind === 'file') link.searchParams.set('builtin', 'workspace')
  if (plan.kind === 'channel') {
    if (!channel) throw new Error('Missing seeded channel')
    link.searchParams.set('channel', channel.id)
  }
  await loginWithStoredTokens(page, scenario.origin, scenario.owner, link.pathname + link.search)
  await expect(page).not.toHaveURL(/\/app\/spaces\//)
  if (plan.kind === 'home' || plan.kind === 'channel') {
    await expect(page).toHaveURL(/\/servers\/[^/]+\/channels\//)
  }
  if (plan.kind === 'channel' && channel) {
    await expect(page.getByText(channel.name).first()).toBeVisible()
  }
  if (plan.kind === 'builtin' && plan.builtinKey === 'cloud-computers') {
    await expect(page).toHaveURL(/\/app\/computers(?:\?|$)/)
    await expect(page.locator('main h1')).toBeVisible()
  } else if (plan.kind === 'builtin') {
    await expect(page.getByText(/Workspace|App Center|Space Apps/i).first()).toBeVisible()
  }
  if (plan.fileName) {
    const entry = page.getByText(plan.fileName, { exact: true }).first()
    await expect(entry).toBeVisible()
    await entry.click()
  }
  if (plan.previewText)
    await expect(page.getByText(plan.previewText, { exact: true }).first()).toBeVisible()
  await capture(page, plan.screenshot)
}

test.describe('docs screenshot capture', () => {
  test.beforeAll(async () => {
    await ensureScreenshotDir()
  })

  test('captures seeded IM product scenarios', async ({ page }) => {
    const session = await readSession()
    const scenarios = session.scenarios?.length ? session.scenarios : [session]

    for (const scenario of scenarios) {
      await captureScenario(page, scenario)
    }
  })
})
