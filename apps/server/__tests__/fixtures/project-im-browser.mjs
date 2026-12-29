import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { getRequestListener } from '@hono/node-server'
import { Server } from 'socket.io'
import { identifySocketAccount } from '../../src/modules/identity/realtime/account-session'
import { setupNotificationCenter } from '../../src/modules/notifications/realtime/notification-center'
export async function checkProjectBrowser(openProject, bundle, linkTestComputer) {
  const require = createRequire(new URL('../../../web/package.json', import.meta.url))
  const { chromium } = require('@playwright/test')
  const http = createServer()
  await new Promise((resolve) => http.listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + http.address().port
  const { site, project, owner, viewer } = await openProject(origin)
  const io = new Server(http)
  io.use(async (socket, next) => {
    try {
      const session = await identifySocketAccount(socket, site.db, site.site)
      socket.data.userId = session.userId
      socket.data.sessionId = session.sessionId
      next()
    } catch {
      next(Error('auth'))
    }
  })
  const stop = await setupNotificationCenter(io, site.db)
  const listener = getRequestListener(site.app.fetch)
  http.on('request', (req, res) => {
    if (req.url === '/')
      res
        .writeHead(200, { 'Content-Type': 'text/html' })
        .end('<div id="app"></div><script src="/ui.js"></script>')
    else if (req.url === '/ui.js')
      res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(readFileSync(bundle))
    else if (!req.url.startsWith('/socket.io')) listener(req, res)
  })
  let browser
  try {
    const worker = await linkTestComputer({ site, project, owner })
    browser = await chromium.launch({
      executablePath: process.env.SHADOW_TEST_CHROMIUM,
      args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
    })
    async function tab(person) {
      const ctx = await browser.newContext({ locale: 'en-US' })
      const [name, value] = person.cookie.split('=')
      await ctx.addCookies([{ url: origin, name, value, httpOnly: true }])
      await ctx.addInitScript(() => {
        window.peers = []
        const Peer = RTCPeerConnection
        window.RTCPeerConnection = class extends Peer {
          constructor(...args) {
            super(...args)
            window.peers.push(this)
          }
        }
      })
      const page = await ctx.newPage()
      page.on('pageerror', (e) => console.log('pageerror', e.message.slice(0, 120)))
      page.on('response', (r) => {
        if (r.status() >= 400) console.log('failed', new URL(r.url()).pathname, r.status())
      })
      page.setDefaultTimeout(9000)
      await page.goto(origin)
      await page.locator('textarea').first().waitFor()
      return page
    }
    const a = await tab(owner),
      b = await tab(viewer)
    const input = a.locator('textarea').first()
    const question = worker?.prompt ?? 'hello browser IM'
    await input.fill(question)
    await b.locator('.chat-typing-indicator').waitFor()
    await input.press('Enter')
    await b.getByText(question, { exact: true }).first().waitFor()

    await a.getByRole('button', { name: 'Ask my Bot (private)' }).first().click()
    await a
      .getByRole('status')
      .filter({ hasText: /Waiting for reply/i })
      .first()
      .waitFor()
    const answer = worker ? 'done' : 'private answer'
    if (worker) await worker.run()
    else {
      await site.client`UPDATE cloud_agent_turns SET status='running',reply='private partial'`
      await a.getByText('private partial', { exact: true }).waitFor()
      await site.client`UPDATE cloud_agent_turns SET status='completed',reply='private answer'`
    }
    await a.getByText(answer, { exact: true }).waitFor()
    if (await b.getByText(answer, { exact: true }).count()) throw Error('Private reply was visible')
    await a.getByRole('button', { name: 'Reply to channel as me' }).click()
    await b.getByText(answer, { exact: true }).first().waitFor()
    await input.fill('\x60\x60\x60poll single\nPick\n- Alpha\n- Beta\n\x60\x60\x60')
    await input.press('Enter')
    await b.locator('.chat-poll-option').first().click()
    await a.locator('.chat-poll-opt-stat').filter({ hasText: '100%' }).first().waitFor()

    await b.reload()
    await b.locator('.chat-poll-option[aria-pressed=true]').waitFor()
    await input.fill('\x60\x60\x60actions\nReview|Send review\n\x60\x60\x60')
    await input.press('Enter')
    await b.locator('.chat-quick-action-btn').first().click()
    await a.getByText('Send review', { exact: true }).first().waitFor()
    await b.reload()
    await b.locator('.chat-quick-action-btn[aria-pressed=true]:disabled').waitFor()

    if (process.env.SHADOW_TEST_IM_RTC !== '1') return
    {
      for (const p of [a, b]) await p.locator('.channel-voice-link').first().click()
      await Promise.all(
        [a, b].map((p) =>
          p.locator('.chat-voice-grid[data-count="2"]').waitFor({ timeout: 20000 }),
        ),
      )
      for (const p of [a, b])
        await p.waitForFunction(async () => {
          for (const peer of window.peers)
            for (const r of (await peer.getStats()).values())
              if (r.type === 'inbound-rtp' && r.kind === 'audio' && r.bytesReceived > 0) return true
          return false
        })
      await a.locator('[aria-label="Turn on camera"]').first().click()
      await b.waitForFunction(() =>
        Array.from(document.querySelectorAll('video')).some(
          (v) => v.videoWidth > 0 && v.currentTime > 0,
        ),
      )
      await a.locator('[aria-label="Share screen"]').first().click()
      await b.waitForFunction(
        () =>
          Array.from(document.querySelectorAll('video')).filter(
            (v) => v.videoWidth > 0 && v.currentTime > 0,
          ).length >= 2,
      )
    }
  } finally {
    await browser?.close()
    await stop()
    io.close()
    http.close()
    await site.close()
  }
}
