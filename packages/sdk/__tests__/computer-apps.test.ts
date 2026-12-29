import { expect, it } from 'vitest'
import { NinoidCompute } from '../src/compute'
import { ShadowPlatformClient } from '../src/platform'

it('scopes application reads and writes separately from computer provisioning', async () => {
  const requests: { url: string; body: unknown }[] = []
  const api = new ShadowPlatformClient('https://cloud.test', async (input, init) => {
    const url = new URL(String(input))
    requests.push({
      url: url.pathname + url.search,
      body: init?.body ? JSON.parse(String(init.body)) : null,
    })
    return Response.json({})
  })
  await api.listComputerApplications({ computerId: 'one', limit: 8, q: 'album', offset: 8 })
  await api.getApplicationProjects('one', 'my group')
  const data = {
    name: 'Paper',
    requestId: 'first',
    entry: 'album/index.html',
    revision: 3,
    computerId: 'one',
  }
  await api.createComputerApplication(data)
  const fence = { action: 'rollback' as const, target: 1, generation: 3, requestId: 'back' }
  await api.changeComputerApplication('first', fence)
  await api.getApplicationLogs('second')
  expect(api.applicationLaunchPath('second')).toBe('/api/cloud/computers/apps/second/open')
  await api.beginApplicationVisit('second')
  expect(requests).toEqual([
    { url: '/api/cloud/computers/apps?computerId=one&limit=8&q=album&offset=8', body: null },
    { url: '/api/cloud/computers/apps/projects/one?q=my+group', body: null },
    { url: '/api/cloud/computers/apps', body: data },
    { url: '/api/cloud/computers/apps/first', body: fence },
    { url: '/api/cloud/computers/apps/second/logs', body: null },
    { url: '/api/cloud/computers/apps/second/open', body: {} },
  ])
})

it('keeps application configuration outside bot calls and checks the deletion target', async () => {
  const sent: unknown[] = []
  const compute = new NinoidCompute(
    'https://compute.example.test',
    'c'.repeat(64),
    async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)))
      return Response.json({ ok: true })
    },
  )
  const environment = { BANNER: 'Hello' }
  await compute.rollback('app', 'paper', 3, 1, 'again', environment)
  expect(() => compute.rollback('bot', 'paper', 3, 1, 'again', environment)).toThrow()
  await compute.deleteApp('paper', 4, 'paper')
  expect(sent).toEqual([
    { op: 'app.rollback', name: 'paper', version: 3, target: 1, key: 'again', environment },
    { op: 'app.delete', name: 'paper', version: 4, confirm: 'paper' },
  ])
})
