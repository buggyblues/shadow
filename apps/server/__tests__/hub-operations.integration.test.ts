import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { expect, it, vi } from 'vitest'
import { dockerSandboxRunner } from '../src/lib/docker-sandbox-runner'
import { docker } from '../src/lib/harness-docker'
import { processJob } from '../src/modules/compute/services/sandbox-job.service'
import { platformSite } from './fixtures/platform-site'

it.skipIf(process.env.SHADOW_TEST_OPERATIONS !== '1')(
  'reviews a report, controls hosting and commits a sandbox output through the built Hub',
  async () => {
    const { chromium } = createRequire(new URL('../../web/package.json', import.meta.url))(
      '@playwright/test',
    )
    const password = randomUUID()
    vi.stubEnv('SHADOW_TEST_TEAM_PASSWORD', password)
    const image = await docker(
      'image',
      'inspect',
      '--format',
      '{{.Id}}',
      process.env.SHADOW_TEST_HARNESS!,
    )
    vi.stubEnv('SHADOW_AGENT_RELEASE', 'offline')
    vi.stubEnv(
      'SHADOW_HARNESS_RELEASES',
      JSON.stringify([
        {
          releaseId: 'offline',
          harnessId: 'ninoid-deepseek',
          harnessVersion: '0.3.0-rc.4',
          sdkVersion: '0.1.41',
          imageId: await docker(
            'image',
            'inspect',
            '--format',
            '{{.Id}}',
            process.env.SHADOW_TEST_NINOID!,
          ),
        },
      ]),
    )
    const site = await platformSite(undefined, image)
    const { origin } = site
    try {
      const browser = await chromium.launch({
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      })
      try {
        const page = await browser.newPage({ locale: 'zh-CN' })
        page.setDefaultTimeout(12000)
        const author = await browser.newContext()
        const headers = { origin }
        const login = await page.request.post(origin + '/api/auth/sign-in/email', {
          headers,
          data: { email: 'team@example.test', password },
        })
        expect(login.status()).toBe(200)
        const { user } = await login.json()
        await site.client`update account_profiles set role='curator' where user_id=${user.id}`
        const create = await author.request.post(origin + '/api/auth/sign-up/email', {
          headers,
          data: { name: 'River', email: randomUUID() + '@example.test', password: randomUUID() },
        })
        expect(create.status()).toBe(200)
        const notes = origin + '/api/v1/notes'
        const note = await author.request.post(notes, {
          headers,
          data: { title: 'Review', body: 'Test note', visibility: 'public' },
        })
        const { id, revision } = await note.json()
        expect(
          (
            await author.request.post(notes + '/' + id + '/publish', {
              headers: { origin, 'if-match': JSON.stringify(String(revision)) },
            })
          ).ok(),
        ).toBe(true)
        expect(
          (
            await page.request.post(notes + '/' + id + '/reports', {
              headers,
              data: { reason: 'spam', detail: 'Review this note' },
            })
          ).status(),
        ).toBe(204)
        expect((await author.request.get(notes + '/reports/queue')).status()).toBe(403)
        await page.goto(origin + '/community/mine')
        await page.getByText('举报审核', { exact: true }).click()
        await page.getByText('Review this note').waitFor()
        await page.getByText('标为已处理').click()
        await page.getByText('暂无待处理的举报').waitFor()
        expect((await (await page.request.get(notes + '/reports/queue')).json()).items).toEqual([])
        await page.goto(origin + '/community/cloud?tab=computers')
        const hosting = page.locator('.cloud-operations')
        await hosting.locator('summary').click()
        await hosting.locator('input').fill('Review runner')
        await hosting.locator('select').last().selectOption('first')
        await hosting.locator('button').first().click()
        await hosting.locator('[role=status]').filter({ hasText: 'v1' }).waitFor()
        await hosting.locator('select').last().selectOption('second')
        await hosting.getByRole('button', { name: '发布', exact: true }).click()
        await hosting.locator('[role=status]').filter({ hasText: 'v2' }).waitFor()
        await hosting.getByRole('button', { name: '回滚' }).click()
        await hosting.locator('[role=status]').filter({ hasText: 'v1' }).waitFor()
        await hosting.getByRole('button', { name: '启动', exact: true }).click()
        await hosting.locator('[role=status]').filter({ hasText: 'running' }).waitFor()
        await hosting.getByRole('button', { name: '停止接收新任务' }).click()
        await hosting.locator('[role=status]').filter({ hasText: 'draining' }).waitFor()
        await hosting.getByRole('button', { name: '停止', exact: true }).click()
        await hosting.locator('[role=status]').filter({ hasText: 'stopped' }).waitFor()
        if (process.env.SHADOW_TEST_INTERACTIVE === '1') {
          const machines = origin + '/api/cloud/computers'
          const created = await page.request.post(machines, {
            headers: { origin, 'Idempotency-Key': randomUUID() },
            data: { name: 'Disposable lifecycle', template: 'node', launch: true },
          })
          expect(created.status()).toBe(201)
          const instance = await created.json()
          async function read() {
            const body = await (await page.request.get(machines)).json()
            return body.computers.find((row: { id: string }) => row.id === instance.id)
          }
          const ready = async () =>
            expect.poll(async () => (await read())?.runtime?.ready, { timeout: 60000 }).toBe(true)
          await ready()
          const settings = page.locator('.cloud-operations').filter({ hasText: '电源与规格' })
          async function control(label: string) {
            await page.reload()
            await page.locator('.cloud-machine-manage').click()
            await settings.locator('summary').click()
            if (label === '调整规格') await settings.locator('[name=idleMinutes]').fill('45')
            const response = page.waitForResponse(
              (r: { url(): string }) => r.url() === machines + '/' + instance.id + '/actions',
            )
            await settings.getByRole('button', { name: label, exact: true }).click()
            await settings.getByRole('button', { name: '确认', exact: true }).click()
            expect((await response).ok()).toBe(true)
          }
          await control('重启')
          await ready()
          await control('停止')
          await expect
            .poll(async () => (await read())?.runtime?.status, { timeout: 45000 })
            .toBe('stopped')
          await control('调整规格')
          expect((await read()).runtime.spec.idleMinutes).toBe(45)
          await control('销毁电脑并保留工作区')
          expect(await read()).toBeUndefined()
          expect(
            (
              await page.request.get(
                origin + '/api/cloud/sandbox-workspaces/' + instance.workspaceId,
              )
            ).ok(),
          ).toBe(true)
        }
        const computer = await page.request.post(origin + '/api/cloud/computers', {
          headers: { origin, 'Idempotency-Key': randomUUID() },
          data: { name: 'Review computer', template: 'node', launch: false },
        })
        expect(computer.ok()).toBe(true)
        await page.reload()
        await page.locator('.cloud-machine-manage').click()
        const agent = page.locator('.cloud-operations').filter({ hasText: '私有 Bot 任务' })
        await agent.locator('summary').click()
        const click = (name: string) => agent.getByRole('button', { name, exact: true }).click()
        await agent
          .locator('input[type=text], input:not([type])')
          .fill(randomUUID().replaceAll('-', '').repeat(2))
        await click('授权')
        await agent.getByRole('button', { name: /^确认 [0-9A-F]{8}$/ }).click()
        await click('撤销')
        await agent.getByText('撤销', { exact: true }).waitFor({ state: 'hidden' })
        await agent.locator('form textarea').fill('Scheduled check')
        await click('创建')
        await click('暂停')
        await click('恢复')
        await click('删除')
        await click('确认')
        await agent.locator('article').waitFor({ state: 'hidden' })
        await agent.locator('select').selectOption('webhook')
        await agent.locator('form textarea').fill('Webhook check')
        await click('创建')
        await agent.locator('code').waitFor()
        const secret = await agent.locator('pre').innerText()
        const endpoint = await agent.locator('code').innerText()
        expect(endpoint.startsWith(origin + '/api/cloud/events/')).toBe(true)
        const event = randomUUID()
        const fire = async (key: string) =>
          (
            await fetch(endpoint, {
              method: 'POST',
              headers: { authorization: 'Bearer ' + key, 'Idempotency-Key': event },
              redirect: 'error',
              body: '{}',
            })
          ).status
        expect(await fire(secret)).toBe(202)
        expect(await fire(secret)).toBe(200)
        await click('隐藏')
        await click('更换密钥')
        await click('确认')
        await agent.locator('code').waitFor()
        const rotated = await agent.locator('div > pre').first().innerText()
        expect(rotated !== secret).toBe(true)
        expect(await fire(secret)).toBe(404)
        expect(await fire(rotated)).toBe(200)
        await click('隐藏')
        await click('删除')
        await click('确认')
        await agent.getByRole('button', { name: '删除', exact: true }).waitFor({ state: 'hidden' })
        const delivery = agent
          .locator('article')
          .filter({ hasText: 'Webhook check' })
          .filter({ hasText: 'webhook · queued' })
        await delivery.getByRole('button').click()
        await agent.locator('article').filter({ hasText: 'webhook · cancelled' }).waitFor()
        const server = randomUUID(),
          room = randomUUID(),
          message = randomUUID()
        await site.client`insert into servers(id,name,owner_id,invite_code) values(${server},'Studio',${user.id},'invite')`
        await site.client`insert into members(user_id,server_id) values(${user.id},${server})`
        await site.client`insert into channels(id,server_id,name,is_private) values(${room},${server},'Review',true)`
        await site.client`insert into channel_members(user_id,channel_id) values(${user.id},${room})`
        await site.client`insert into messages(id,channel_id,author_id,content) values(${message},${room},${user.id},'Review note')`
        await agent.locator('select').first().selectOption('im')
        await agent.locator('select').last().selectOption(room)
        await click('创建')
        await agent.locator('[name=messageId]').fill(message)
        await agent.locator('[name=body]').fill('Review note')
        await click('交给 Bot 处理')
        await agent
          .locator('article')
          .filter({ hasText: 'im · queued' })
          .filter({ hasText: 'Review note' })
          .getByRole('button')
          .click()
        await agent.locator('article').filter({ hasText: 'im · cancelled' }).waitFor()
        await click('删除')
        await click('确认')
        await agent.getByRole('button', { name: '删除', exact: true }).waitFor({ state: 'hidden' })
        await agent.locator('textarea').first().fill('Check the workspace')
        await click('发送')
        await agent.locator('article').filter({ hasText: 'queued' }).getByRole('button').click()
        await agent
          .locator('article')
          .filter({ hasText: 'Check the workspace' })
          .filter({ hasText: 'cancelled' })
          .waitFor()
        const jobs = page.locator('.cloud-operations').filter({ hasText: '沙箱任务' })
        await jobs.locator('summary').click()
        await jobs.locator('select').selectOption('python')
        await jobs
          .locator('textarea')
          .first()
          .fill("print('from docker')\nopen('answer.txt','w').write('result 42')")
        await jobs.locator('textarea').last().fill('answer.txt')
        await jobs.locator('input[type=checkbox]').check()
        await jobs.getByRole('button', { name: '运行', exact: true }).click()
        await jobs.locator('[role=status]').filter({ hasText: 'queued' }).waitFor()
        const runner = await dockerSandboxRunner(process.env.SHADOW_TEST_RUNTIME!, [user.id])
        expect(await processJob(site.db, runner)).toBe(true)
        await jobs.locator('[role=status]').filter({ hasText: 'saved' }).waitFor()
        await jobs.locator('pre').filter({ hasText: 'from docker' }).waitFor()
        await jobs.locator('pre').filter({ hasText: 'result 42' }).waitFor()
        await jobs.locator('select').selectOption('text-stats')
        await jobs.locator('textarea').fill('cancel this job')
        await jobs.getByRole('button', { name: '运行', exact: true }).click()
        await jobs.getByRole('button', { name: '取消任务' }).click()
        await jobs.locator('[role=status]').filter({ hasText: 'cancelled' }).waitFor()
        await page.locator('.computer-detail-tabs').getByText('文件', { exact: true }).click()
        await page.locator('.workspace-row-select').filter({ hasText: 'answer.txt' }).waitFor()
        const binary = Buffer.from([0, 255, 1, 64])
        await page.locator('input[type=file]').setInputFiles({
          name: 'sibling.bin',
          mimeType: 'application/octet-stream',
          buffer: binary,
        })
        await page.locator('.workspace-row-select').filter({ hasText: 'sibling.bin' }).waitFor()
        const answer = page.locator('.workspace-row-select').filter({ hasText: 'answer.txt' })
        await answer.click()
        await page.locator('.workspace-code-preview').filter({ hasText: 'result 42' }).waitFor()
        await page.getByRole('button', { name: '编辑', exact: true }).click()
        await page.locator('.workspace-preview textarea').fill('result 43')
        await page.getByRole('button', { name: '保存', exact: true }).click()
        await page.locator('.workspace-code-preview').filter({ hasText: 'result 43' }).waitFor()
        const control = await (await page.request.get(origin + '/api/cloud/computers')).json()
        const workspace = control.computers[0].workspace
        const original = await page.request.get(
          origin +
            '/api/cloud/sandbox-workspaces/' +
            workspace.workspaceId +
            '/file?revision=' +
            workspace.revision +
            '&path=sibling.bin',
        )
        expect(await original.body()).toEqual(binary)
        await page.getByRole('button', { name: '版本历史' }).click()
        await page
          .locator('.workspace-history-list li')
          .nth(1)
          .getByRole('button', { name: '恢复到此版本' })
          .click()
        await answer.click()
        await page.locator('.workspace-code-preview').filter({ hasText: 'result 42' }).waitFor()
      } finally {
        await browser.close()
      }
    } finally {
      vi.unstubAllEnvs()
      await site.close()
    }
  },
  300000,
)
