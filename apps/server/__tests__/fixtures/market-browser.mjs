import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const require = createRequire(new URL('../../../web/package.json', import.meta.url))
const { chromium, expect } = require('@playwright/test')
const button = (page, name) => page.getByRole('button', { name, exact: true })
const dialog = (page) => page.locator('dialog[open]')

async function download(page, file) {
  const [saved] = await Promise.all([
    page.waitForEvent('download'),
    button(page, '下载文件').click(),
  ])
  assert.equal(saved.suggestedFilename(), file.name)
  assert.deepEqual(await readFile(await saved.path()), file.buffer)
}

// Serve built static files and use the same in-process Hono instance as the
// API tests. No connection, including a socket, may leave this fixture.
async function tab(browser, dist, app, origin, account, source) {
  const ctx = await browser.newContext({
    locale: 'zh-CN',
    viewport: { width: 1360, height: 860 },
    serviceWorkers: 'block',
  })
  await ctx.routeWebSocket('**/*', (ws) => ws.close())
  await ctx.route('**/*', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== origin) return route.abort()
    if (url.pathname.startsWith('/api/')) {
      const headers = new Headers({
        host: url.host,
        origin,
        cookie: account.cookie,
        'x-real-ip': source,
      })
      for (const key of ['content-type', 'accept', 'range']) {
        const value = request.headers()[key]
        if (value) headers.set(key, value)
      }
      const reply = await app.request(url.href, {
        method: request.method(),
        headers,
        body: request.postDataBuffer() ?? undefined,
      })
      const forwarded = {}
      for (const key of ['content-type', 'content-disposition', 'content-range', 'accept-ranges']) {
        const value = reply.headers.get(key)
        if (value) forwarded[key] = value
      }
      return route.fulfill({
        status: reply.status,
        headers: forwarded,
        body: Buffer.from(await reply.arrayBuffer()),
      })
    }
    const path = url.pathname.replace(/^\/(?:community\/)?/, '')
    if (request.resourceType() === 'document')
      return route.fulfill({ path: join(dist, 'index.html') })
    if (!/^assets\/[A-Za-z0-9_./-]+$/.test(path) || path.includes('..')) return route.abort()
    return route.fulfill({ path: join(dist, path) })
  })
  const page = await ctx.newPage()
  page.setDefaultTimeout(10_000)
  await page.goto(origin + '/community/?tab=market')
  return page
}
export async function checkMarketBrowser(dist, app, origin, seller, buyer) {
  const browser = await chromium.launch()
  try {
    const owner = await tab(browser, dist, app, origin, seller, '2001:db8::21')
    const title = '配色手册-' + randomUUID().slice(0, 10)
    const file = { name: '配色手册.txt', mimeType: 'text/plain', buffer: Buffer.from(randomUUID()) }
    await owner.locator('.market-toolbar').getByText('我的店铺').click()
    await button(owner.locator('.market-shop'), '发布商品').click()
    const edit = dialog(owner)
    const field = (name) => edit.getByLabel(name, { exact: true })
    await expect(field('商品名称')).toBeFocused()
    await expect(edit.getByRole('heading', { name: '上架商品' })).toBeVisible()
    await expect(edit.locator('.market-amount img')).toBeVisible()
    await field('商品名称').fill(title)
    await field('商品分类').selectOption('tutorial')
    await field('价格（虾币）').fill('120')
    await field('商品介绍').fill('从一个日落场景开始，学习调色。')
    const tag = '调色-' + randomUUID().slice(0, 8)
    await button(edit, '搜索标签').click()
    await expect(field('搜索标签')).toBeFocused()
    await field('搜索标签').fill(tag)
    await field('搜索标签').press('Enter')
    await field('选择文件').setInputFiles(file)
    await edit.getByRole('switch').check()
    await button(edit, '确认上架').click()
    await expect(owner.locator('.market-inventory')).toContainText(title)

    const reader = await tab(browser, dist, app, origin, buyer, '2001:db8::22')
    const search = reader.locator('.community-search input')
    await search.fill(tag)
    await search.press('Enter')
    await reader.locator('.market-listing').filter({ hasText: title }).click()
    await button(reader, '立即购买').click()
    const receipt = dialog(reader)
    await expect(receipt).toContainText('680')
    const id = new URL(reader.url()).searchParams.get('product')
    assert(id)
    const item = await (await seller.request('/products/' + id)).json()
    const priceChange = await seller.request('/shops/' + item.shopId + '/products/' + id, 'PUT', {
      expectedUpdatedAt: item.updatedAt,
      basePrice: 135,
      idempotencyKey: randomUUID(),
    })
    assert.equal(priceChange.status, 200)
    const pay = receipt.getByRole('button', { name: /确认支付/ })
    await pay.click()
    await expect(receipt.getByRole('alert')).toBeVisible()
    await expect(pay).toBeDisabled()
    assert.equal((await (await buyer.request('/wallet')).json()).balance, 800)
    await button(receipt, '刷新').click()
    await expect(reader.locator('.purchase-bar')).toContainText('135')
    await button(reader, '立即购买').click()
    await expect(receipt).toContainText('665')
    await pay.click()
    await expect(receipt).toContainText('支付成功')
    await download(reader, file)
    await button(receipt, '申请退款').click()
    await expect(receipt).toHaveCount(1)
    await expect(receipt).toContainText(title)
    await expect(receipt.locator('.money-amount')).toContainText('135')
    await expect(receipt.locator('textarea')).toBeFocused()
    await reader.keyboard.press('Escape')
    await button(receipt, '评价').click()
    await expect(receipt).toHaveCount(1)
    const review = receipt.locator('textarea')
    await expect(review).toBeFocused()
    await receipt.getByRole('radio', { name: '4 星' }).check()
    await review.fill('从颜色分层开始，容易跟上。')
    await button(receipt, '提交评价').click()
    await expect(receipt).toContainText('从颜色分层开始，容易跟上。')
    await button(receipt, '查看订单').click()
    await expect(reader.locator('#profile-edit')).toContainText('已完成')
    const rights = await (await buyer.request('/entitlements')).json()
    const grant = rights.find((item) => item.usable && item.paidFile)
    assert(grant)
    await button(owner.locator('.market-inventory'), '下架').click()
    await button(dialog(owner), '下架').click()
    await expect(owner.locator('body')).toContainText('还没有在售商品')
    await reader.locator('.ui-settings-parent').click()
    await expect(reader.locator('.billing-body')).toContainText(title)
    await reader.setViewportSize({ width: 320, height: 844 })
    await button(reader, '查看订单').click()
    await download(reader, file)

    await owner.locator('.market-toolbar').getByText('销售订单', { exact: true }).click()
    await owner.locator('.market-orders').getByRole('button').first().click()
    await button(dialog(owner), '退款').click()
    await button(dialog(owner), '退款').click()
    await expect(owner.locator('.market-orders')).toContainText('已退款')
    await reader.reload()
    await expect(reader.locator('#profile-edit')).toContainText('已退款')
    await expect(reader.getByRole('button', { name: /下载/ })).toHaveCount(0)
    assert.equal((await (await buyer.request('/wallet')).json()).balance, 800)
    const revoked = await buyer.request('/entitlements/' + grant.id + '/download')
    assert.equal(revoked.status, 403)

    const pack = '海岛模板-' + randomUUID().slice(0, 10)
    const extra = {
      name: '完整素材版.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from(randomUUID()),
    }
    await owner.goto(origin + '/community/?tab=market')
    await owner.locator('.market-toolbar').getByText('我的店铺').click()
    await button(owner.locator('.market-shop'), '发布商品').click()
    await field('商品名称').fill(pack)
    await field('价格（虾币）').fill('120')
    await field('选择文件').setInputFiles(file)
    const options = edit.locator('.market-option')
    await button(edit, '添加规格').click()
    await expect(options.first().getByLabel('规格', { exact: true })).toBeFocused()
    await button(edit, '添加规格').click()
    await expect(options.last().getByLabel('规格', { exact: true })).toBeFocused()
    await options.first().getByLabel('规格', { exact: true }).fill('基础版')
    const deluxe = options.last()
    await deluxe.getByLabel('规格', { exact: true }).fill('完整素材版')
    await deluxe.getByLabel('价格（虾币）', { exact: true }).fill('198')
    await deluxe.getByRole('switch').check()
    await expect(button(edit, '确认上架')).toBeDisabled()
    await deluxe.getByLabel('选择文件', { exact: true }).setInputFiles(extra)
    await deluxe.getByLabel('此规格包含').fill('额外 32 组动画素材')
    await button(edit, '确认上架').click()
    await expect(owner.locator('.market-inventory')).toContainText(pack)
    await reader.goto(origin + '/community/?tab=market')
    await search.fill(pack)
    await search.press('Enter')
    await reader.locator('.market-listing').filter({ hasText: pack }).click()
    await expect(button(reader, '基础版')).toHaveAttribute('aria-pressed', 'true')
    await expect(reader.locator('.purchase-bar')).toContainText('120')
    await button(reader, '完整素材版').click()
    await expect(reader.locator('.product-info')).toContainText('额外 32 组动画素材')
    await expect(reader.locator('.purchase-bar')).toContainText('198')
    await button(reader, '立即购买').click()
    await expect(receipt).toContainText('完整素材版')
    await expect(receipt).toContainText('602')
    await pay.click()
    await download(reader, extra)
    assert.equal((await (await buyer.request('/wallet')).json()).balance, 602)

    await reader.goto(origin + '/community/profile?section=wallet')
    const wallet = reader.locator('.wallet-home')
    const ledger = wallet.getByRole('link', { name: '余额明细' })
    await ledger.click()
    await expect(wallet).toBeVisible()
    await expect(receipt.getByRole('heading', { name: '余额明细' })).toBeVisible()
    const transaction = receipt.locator('[title="交易凭证"]').first()
    await transaction.click()
    await expect(receipt).toHaveCount(1)
    await expect(receipt.getByRole('heading', { name: '交易凭证' })).toBeVisible()
    await reader.keyboard.press('Escape')
    await expect(transaction).toBeFocused()
    await reader.keyboard.press('Escape')
    await expect(receipt).toHaveCount(0)
    await expect(ledger).toBeFocused()
    await reader.goForward()
    await expect(receipt).toHaveCount(1)
    await reader.goBack()
    await expect(receipt).toHaveCount(0)
  } finally {
    await browser.close()
  }
}
