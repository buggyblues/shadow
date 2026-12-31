import { randomUUID } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { Database } from '../src/db'
import { customDomain } from '../src/lib/application-contract'
import { AppProblem } from '../src/lib/computer-apps'
import { appEdge, openComputerApp } from '../src/modules/applications/services/computer-app-access'
import {
  type AppRuntime,
  appOrigin,
  loadAppRuntime,
} from '../src/modules/applications/services/computer-app-runtime'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

function publicSite() {
  const one = randomUUID(),
    two = randomUUID()
  const url = (id: string) => 'https://app-' + id + '.apps.example.org'
  let id = one
  const db = {
    select: () => ({
      from: () => ({
        where: async () => [{ id, userId: 'publisher', audience: 'public', accessEpoch: 1 }],
      }),
    }),
  } as unknown as Database
  const call = vi
    .fn<AppRuntime['call']>()
    .mockResolvedValue({ status: 200, version: 1, data: Buffer.from('OK').toString('base64') })
  const runtime: AppRuntime = {
    origin: (name) => 'https://' + name,
    zone: 'apps.example.org',
    call,
    enabled: () => true,
    onlineLimit: async () => 2,
  }
  return {
    db,
    edge: appEdge(db, runtime, () => true),
    one,
    two,
    choose: (other: string) => {
      id = other
    },
    url,
    call,
    runtime,
  }
}

it('returns an uncached public origin without minting a private visit', async () => {
  const { db, runtime, one, url, call } = publicSite()
  const actor = { userId: randomUUID(), sessionId: randomUUID() }
  const launch = await openComputerApp(db, runtime, () => true, one, actor, 'isolated')
  expect(await launch.json()).toEqual({ origin: url(one), ticket: null })
  expect(launch.headers.get('cache-control')).toContain('no-store')
  expect(launch.headers.get('set-cookie')).toBeNull()
  const link = await openComputerApp(db, runtime, () => true, one, actor)
  expect(link.status).toBe(303)
  expect(link.headers.get('location')).toBe(url(one))
  expect((await openComputerApp(db, runtime, () => false, one, actor, 'isolated')).status).toBe(404)
  expect(call).not.toHaveBeenCalled()
})

it('keeps account hosts out of both the managed zone and approved customer names', () => {
  vi.stubEnv('SHADOW_ACCOUNT_ORIGIN', 'https://account.example.net')
  vi.stubEnv('SHADOW_ACCOUNT_ALIASES', 'https://login.eu.example.net, https://login.example.org')
  vi.stubEnv('SHADOW_APP_CUSTOM_ZONES', 'example.net')
  for (const alias of [
    'account.example.net',
    'sub.account.example.net',
    'login.eu.example.net',
    'eu.example.net',
    'www.login.eu.example.net',
  ])
    expect(() => customDomain(alias, 'apps.example.org')).toThrow('Protected account domain')
  const { runtime, one, url } = publicSite()
  const current = {
    id: one,
    alias: 'blog.example.net',
    verifiedUntil: new Date(Date.now() + 100000),
  }
  expect(appOrigin(runtime, current)).toBe('https://blog.example.net')
  vi.stubEnv('SHADOW_ACCOUNT_ALIASES', 'https://blog.example.net')
  expect(appOrigin(runtime, current)).toBe(url(one))
  vi.stubEnv('SHADOW_ACCOUNT_ALIASES', '')
  vi.stubEnv('SHADOW_APP_CUSTOM_ZONES', '')
  expect(appOrigin(runtime, current)).toBe(url(one))
})

it('requires distinct project grants, a private regular file and a separate account zone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'app-profile-'))
  try {
    const path = join(dir, 'profile')
    const first = { owner: randomUUID(), tenant: 'a', project: 'one', token: 'a'.repeat(64) }
    const second = { owner: randomUUID(), tenant: 'a', project: 'two', token: 'b'.repeat(64) }
    const save = (entry: typeof second, controller = 'https://control.example.org') =>
      writeFileSync(path, JSON.stringify({ controller, profiles: [first, entry] }), { mode: 0o600 })
    vi.stubEnv('SHADOW_ACCOUNT_ORIGIN', 'https://account.example.net')
    vi.stubEnv('SHADOW_APP_DOMAIN', 'apps.example.org')
    vi.stubEnv('SHADOW_ACCOUNT_ALIASES', 'https://auth.apps.example.org')
    vi.stubEnv('SHADOW_APP_LOOPBACK_PORT', '')
    save(second)
    expect(() => loadAppRuntime(path)).toThrow('dedicated')
    vi.stubEnv('SHADOW_ACCOUNT_ALIASES', '')
    expect(loadAppRuntime(path)?.enabled(first.owner)).toBe(true)
    for (const duplicate of [
      { token: first.token },
      { project: first.project },
      { owner: first.owner },
    ]) {
      save({ ...second, ...duplicate })
      expect(() => loadAppRuntime(path)).toThrow('distinct')
    }
    save(second, 'http://control.example.org')
    expect(() => loadAppRuntime(path)).toThrow('HTTPS')
    save(second)
    chmodSync(path, 0o644)
    expect(() => loadAppRuntime(path)).toThrow('private')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('times out stalled uploads and releases all eight slots, leaving a sibling routable', async () => {
  vi.useFakeTimers()
  const { edge, one, two, choose, url, call } = publicSite()
  const slots = Array.from({ length: 8 }, () =>
    edge(
      new Request(url(one), {
        method: 'POST',
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([1]))
          },
        }),
        duplex: 'half',
        headers: { origin: url(one), 'content-type': 'application/octet-stream' },
      } as RequestInit),
    ),
  )
  await vi.advanceTimersByTimeAsync(1)
  expect((await edge(new Request(url(one)))).status).toBe(429)
  choose(two)
  expect((await edge(new Request(url(two)))).status).toBe(200)
  choose(one)
  await vi.advanceTimersByTimeAsync(8000)
  const result = await Promise.all(slots)
  expect(result.map((r) => r.status)).toEqual(Array(8).fill(408))
  expect(call).toHaveBeenCalledTimes(1)
  expect((await edge(new Request(url(one)))).status).toBe(200)
})

it('records only bounded service failure categories, without request or application data', async () => {
  const log = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const { edge, one, url, call } = publicSite()
  const arbitrary = randomUUID()
  call.mockRejectedValue(new AppProblem('not_ready', 503))
  for (let i = 0; i < 3; i++)
    expect((await edge(new Request(url(one) + '/?private=' + arbitrary))).status).toBe(503)
  call.mockRejectedValueOnce(new Error(arbitrary))
  expect((await edge(new Request(url(one)))).status).toBe(503)
  expect(log.mock.calls).toEqual([
    ['Application gateway unavailable', 'not_ready'],
    ['Application gateway unavailable', 'edge_unavailable'],
  ])
  expect((await edge(new Request(url(one), { headers: { host: 'invalid:1234' } }))).status).toBe(
    404,
  )
})
