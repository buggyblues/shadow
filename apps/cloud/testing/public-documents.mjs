import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

const reviewed = {
  privacy: '35f68c7639d236a12c643c70785103131e5f86b731274c6ed8a1e988ad3eab52',
  terms: 'c2bb0dc991b1a7329ac6cd2a48441937d5adb76be38e461a5933de07fbe1de62',
}

// The text shown to readers must match the reviewed source. Check the server
// response without JavaScript, an account, third-party requests or local storage.
export async function verifyPublicDocuments(browser, origin, expect, output) {
  const context = await browser.newContext({
    javaScriptEnabled: false,
    locale: 'zh-CN',
    viewport: { width: 360, height: 780 },
  })
  const page = await context.newPage()
  try {
    const calls = []
    await page.route('**/*', (route) => {
      const req = route.request()
      if (req.method() !== 'GET' || new URL(req.url()).origin !== origin) {
        calls.push(req.method())
        return route.abort()
      }
      return route.continue()
    })
    await page.goto(origin + '/sign-in')
    for (const document of ['privacy', 'terms']) {
      await expect(
        page.locator('.launch-login .ninoid-docs a[href="/' + document + '"]'),
      ).toBeVisible()
    }
    for (const document of ['privacy', 'terms']) {
      const url = origin + '/' + document
      const response = await page.goto(url)
      assert.equal(response.status(), 200)
      assert.equal(response.request().redirectedFrom(), null)
      assert.equal(response.headers()['content-language'], 'zh-CN')
      await expect(page.locator('link[rel=canonical]')).toHaveAttribute('href', url)
      await expect(page.locator('article h1')).toBeVisible()
      await expect(page.locator('script')).toHaveCount(0)
      await expect(page.locator('article a[href^="mailto:"]').first()).toBeVisible()
      const paras = await page.locator('article > :is(h1,h2,p:not(.date),ul)').allTextContents()
      const text = paras.join('').replace(/\s/g, '')
      assert.equal(createHash('sha256').update(text).digest('hex'), reviewed[document])
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        true,
      )
      if (output) await page.screenshot({ path: output + '/' + document + '-narrow.png' })
      await page.setViewportSize({ width: 1280, height: 860 })
      await expect(page.locator('.outline a').first()).toBeVisible()
      if (output) await page.screenshot({ path: output + '/' + document + '-wide.png' })
      await page.setViewportSize({ width: 360, height: 780 })
    }
    assert.deepEqual(calls, [])
    assert.deepEqual(await context.cookies(), [])
    console.log(
      'Hub includes both public documents. Reviewed text matched in a script-free, signed-out browser.',
    )
  } finally {
    await context.close()
  }
}
