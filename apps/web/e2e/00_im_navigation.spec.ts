import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { type E2EUserCredentials, loginWithStoredTokens } from './auth-helpers'

test('anonymous visitors reach the Web login form', async ({ page }) => {
  await page.goto('/app/')
  await expect(page).toHaveURL(/\/app\/login(?:\?|$)/)
  await expect(page.locator('input[type="email"]')).toBeVisible()
})

test('members land in Discover and can open a shared Space channel', async ({ page }) => {
  const root = process.cwd().endsWith(path.join('apps', 'web'))
    ? path.resolve('../..')
    : process.cwd()
  const file = path.resolve(root, process.env.E2E_SESSION_PATH ?? '.tmp/e2e/session.json')
  const session: {
    origin: string
    owner: E2EUserCredentials
    server: { slug: string; name: string }
    channels: { generalId: string }
  } = JSON.parse(await readFile(file, 'utf8'))
  await loginWithStoredTokens(page, session.origin, session.owner, '/app/')
  await expect(page).toHaveURL(/\/app\/discover(?:\/browse)?(?:\?|$)/)
  const slug = encodeURIComponent(session.server.slug)
  const channel = encodeURIComponent(session.channels.generalId)
  await page.goto(`/app/spaces/${slug}?channel=${channel}`)
  await expect(page).toHaveURL((url) => url.pathname === `/app/servers/${slug}/channels/${channel}`)
  await expect(page.getByText(session.server.name, { exact: true }).first()).toBeVisible()
})
