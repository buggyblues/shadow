import { expect, test } from '@playwright/test'

for (const { lang, overview, computer, api } of [
  { lang: '', overview: 'Cloud services', computer: 'Cloud computers', api: 'cloud API reference' },
  { lang: '/zh', overview: '云端服务', computer: '云电脑', api: '云端 API 参考' },
]) {
  test(`${overview} links to the current computer and workspace APIs`, async ({ page }) => {
    const base = `${lang}/platform`
    await page.goto(`${base}/cloud.html`)
    await expect(page.getByRole('heading', { level: 1, name: overview })).toBeVisible()
    await expect(page.locator('a[href*="/platform/cloud-"]')).not.toHaveCount(0)
    await expect(
      page.locator(
        'a[href*="/platform/cloud-saas"], a[href*="/platform/cloud-cli"], a[href*="/platform/cloud-templates"], a[href*="/platform/cloud-plugins"]',
      ),
    ).toHaveCount(0)
    await page.getByRole('link', { name: api, exact: true }).last().click()
    await expect(page).toHaveURL(`${base}/cloud-api.html`)
    await expect(page.getByText('/sandbox-workspaces/:id/file', { exact: true })).toBeVisible()
    await expect(page.getByText('/hostings/:id/revisions', { exact: true })).toBeVisible()
    await page.locator(`a[href="${base}/cloud-computers.html"]`).first().click()
    await expect(page.getByRole('heading', { level: 1, name: computer })).toBeVisible()
    await expect(
      page.getByText('POST /api/cloud/computers/:id/access', { exact: true }),
    ).toBeVisible()
  })
}
