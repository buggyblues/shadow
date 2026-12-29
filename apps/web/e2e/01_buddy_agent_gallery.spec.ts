import fs from 'node:fs/promises'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { type E2EUserCredentials, loginWithStoredTokens } from './auth-helpers'

type Session = {
  origin: string
  owner: E2EUserCredentials
}

const repoRoot = process.cwd().endsWith(path.join('apps', 'web'))
  ? path.resolve(process.cwd(), '../..')
  : process.cwd()
const sessionPath = process.env.E2E_SESSION_PATH
  ? path.resolve(process.env.E2E_SESSION_PATH)
  : path.resolve(repoRoot, '.tmp/e2e/session.json')
const screenshotDir = process.env.E2E_SCREENSHOT_DIR
  ? path.resolve(process.env.E2E_SCREENSHOT_DIR)
  : path.resolve(repoRoot, 'docs/e2e/screenshots')

async function readSession(): Promise<Session> {
  const raw = await fs.readFile(sessionPath, 'utf8')
  return JSON.parse(raw) as Session
}

async function ensureScreenshotDir() {
  await fs.mkdir(screenshotDir, { recursive: true })
}

async function screenshot(page: import('@playwright/test').Page, name: string) {
  await page.screenshot({
    path: path.join(screenshotDir, name),
    fullPage: false,
  })
}

test('opens Buddy conversations, marketplace, and listings without local setup', async ({
  page,
}) => {
  await ensureScreenshotDir()
  const session = await readSession()
  await loginWithStoredTokens(page, session.origin, session.owner, '/app/buddies')
  await expect(page).toHaveURL(/\/app\/settings\/buddy$/)
  await expect(page.getByRole('listbox')).toBeVisible()
  await screenshot(page, '15-settings-buddy-tab.png')

  await page.locator('nav a[href*="/settings/buddy/market"]').click()
  const workspace = page.locator('#workspaceFilter')
  await expect(workspace).toHaveValue('marketplace')
  await workspace.selectOption('myListings')
  const listing = page.locator('a[href$="/marketplace/create"]')
  await expect(listing).toBeVisible()
  await listing.click()
  await expect(page).toHaveURL(/\/app\/marketplace\/create$/)
  await page.locator('a[href*="/settings/buddy/market?section=myListings"]').click()
  await expect(workspace).toHaveValue('myListings')
  await page.goto('/app/marketplace/my-rentals')
  await expect(workspace).toHaveValue('myRented')
})
