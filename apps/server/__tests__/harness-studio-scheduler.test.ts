import { createHash, randomUUID } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Database } from '../src/db'
import type { harnessNodes } from '../src/db/schema'
import { type HarnessRelease } from '../src/lib/harness-contract'
import * as harness from '../src/lib/harness-docker'
import { runtimeCredential } from '../src/lib/project-agent'
import * as bindings from '../src/lib/workload-binding'
import {
  announce,
  offerKey,
  workerCredential,
} from '../src/modules/agents/services/harness-scheduler.service'
import * as computers from '../src/modules/compute/services/computer-control.service'

const owner = randomUUID()
const unlisted = randomUUID()
const noCode = randomUUID()
const noSandbox = randomUUID()
const noHarness = randomUUID()
const users = new Set([owner, noCode, noSandbox, noHarness])
const release: HarnessRelease = {
  releaseId: 'studio-v1',
  harnessId: 'ninoid-opencode',
  harnessVersion: '2.6.7',
  sdkVersion: '0.1.41',
  imageId: 'sha256:' + 'a'.repeat(64),
}
const model = 'openai/gpt-5.4-mini'
const daemon = 'testing'
const capacity = daemon + ' 2 4294967296'

beforeEach(() => {
  vi.stubEnv('SHADOW_AGENT_RELEASE', release.releaseId)
  vi.stubEnv('SHADOW_AGENT_ORIGIN', 'https://studio.test')
  vi.stubEnv('SHADOW_AGENT_MODEL', model)
  vi.stubEnv('SHADOW_AGENT_MODEL_BASE_URL', 'https://proxy.test/v1')
  vi.stubEnv('SHADOW_NATIVE_MODEL_SIGNING_KEY', 'a'.repeat(64))
  vi.stubEnv('SHADOW_AGENT_NETWORK', 'shadow-ninoid-private')
  vi.stubEnv('SHADOW_WORKSPACE_BUCKET', 'private-workspaces')
  vi.stubEnv('SHADOW_HARNESS_USERS', [owner, unlisted, noCode, noSandbox].join(','))
  vi.stubEnv('SHADOW_SANDBOX_USERS', [owner, unlisted, noCode, noHarness].join(','))
  vi.stubEnv('SHADOW_SANDBOX_CODE_USERS', [owner, unlisted, noSandbox, noHarness].join(','))
  vi.stubEnv('SHADOW_ACCESS_ROUTES', '{}')
  for (const key of ['CPU', 'MEMORY_MIB', 'DISK_MIB']) {
    vi.stubEnv('SHADOW_HOST_' + key, undefined)
    vi.stubEnv('SHADOW_HARNESS_' + key, undefined)
  }
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

// Exercise the supervisor without opening Docker sockets or writing credentials.
function node() {
  const info = vi.spyOn(harness, 'docker').mockResolvedValue(capacity)
  const inspect = harness.workerNetwork
  const network = vi
    .spyOn(harness, 'workerNetwork')
    .mockImplementation((binding) =>
      inspect(binding, async () => JSON.stringify(['shadow-ninoid-private', 'b'.repeat(64), true])),
    )
  const loaded = vi.spyOn(bindings, 'nodeBindings').mockResolvedValue([])
  const preflight = vi.fn(async (_release: HarnessRelease) => {})
  const upsert = vi.fn(async (_row: { set: typeof harnessNodes.$inferInsert }) => {})
  const clear = vi.fn(async () => {})
  const db = {
    execute: async () => [{ available: false, ready: true }],
    insert: () => ({ values: () => ({ onConflictDoUpdate: upsert }) }),
    update: () => ({ set: () => ({ where: clear }) }),
  } as unknown as Database
  async function publish(version = release, extra: HarnessRelease[] = []) {
    await announce(
      db,
      { daemon, preflight },
      1,
      new Map([version, ...extra].map((r) => [r.releaseId, r])),
      users,
    )
    return upsert.mock.lastCall?.[0].set.studio
  }
  return { info, network, loaded, preflight, publish, clear, upsert }
}

it('advertises the first Studio worker only for eligible accounts, without credentials or origins', async () => {
  const worker = node()
  vi.stubEnv('SHADOW_AGENT_MODEL', undefined)
  expect(await worker.publish()).toStrictEqual({ release, users: [owner] })
  expect(worker.preflight).toHaveBeenCalledWith(release)
  const dual = { ...release, harnessId: 'ninoid-deepseek', harnessVersion: '0.3.0-rc.4' }
  expect(await worker.publish(dual)).toStrictEqual({ release: dual, users: [owner] })
  expect(worker.network).toHaveBeenCalledWith({
    studio: true,
    network: 'shadow-ninoid-private',
  })
})

it('advertises other healthy drivers when the primary image cannot start', async () => {
  const worker = node()
  const other = {
    ...release,
    releaseId: 'alt',
    harnessId: 'ninoid-deepseek',
    harnessVersion: '0.3.0-rc.4',
  }
  vi.stubEnv('SHADOW_NATIVE_DRIVERS', other.releaseId)
  worker.preflight.mockRejectedValueOnce(Error('unavailable'))
  expect(await worker.publish(release, [other])).toStrictEqual({ release: other, users: [owner] })
})

it('filters per-hosting offers using the same grants and checks a shared image and network once', async () => {
  const worker = node()
  vi.spyOn(computers, 'computerSeeds').mockResolvedValue(() => true)
  const make = (userId: string): bindings.Binding => ({
    userId,
    hostingId: randomUUID(),
    workspaceId: randomUUID(),
    revision: 1,
    releaseId: release.releaseId,
    imageId: release.imageId,
    studio: true,
    url: 'https://studio.test',
    visibilityScope: 'project/one',
    project: 'one',
    agentId: randomUUID(),
    provider: 'opencode',
    model,
    modelBaseUrl: 'https://proxy.test/v1',
    network: 'shadow-ninoid-private',
    apiKey: 'nm1_' + 'd'.repeat(64) + '_' + 'a'.repeat(64),
    agentToken: 'awaiting-placement',
  })
  const allowed = make(owner)
  worker.loaded.mockResolvedValue([allowed, make(noCode), make(noSandbox), make(noHarness)])
  await worker.publish()
  expect(worker.preflight).toHaveBeenCalledOnce()
  expect(worker.network).toHaveBeenCalledOnce()
  expect(worker.upsert.mock.lastCall?.[0].set.offers).toEqual({
    [offerKey(allowed)]: bindings.volumeIdentity(allowed),
  })
  vi.stubEnv('SHADOW_SANDBOX_CODE_USERS', '')
  expect(await worker.publish()).toBeNull()
  expect(worker.upsert.mock.lastCall?.[0].set.offers).toEqual({})
})

it.each([
  ['SHADOW_AGENT_RELEASE', 'unknown'],
  ['SHADOW_AGENT_ORIGIN', 'http://studio.test'],
  ['SHADOW_AGENT_ORIGIN', 'https://studio.test/path'],
  ['SHADOW_AGENT_ORIGIN', 'https://user@studio.test'],
  ['SHADOW_AGENT_NETWORK', 'other'],
  ['SHADOW_AGENT_MODEL_BASE_URL', 'https://proxy.test/v1?query'],
  ['SHADOW_AGENT_MODEL_BASE_URL', ''],
  ['SHADOW_NATIVE_MODEL_SIGNING_KEY', ''],
  ['SHADOW_WORKSPACE_BUCKET', ''],
  ['SHADOW_SANDBOX_CODE_USERS', ''],
  ['SHADOW_HARNESS_USERS', ''],
  ['SHADOW_SANDBOX_USERS', ''],
])('withdraws a Studio offer for invalid %s (%#)', async (key, value) => {
  const worker = node()
  vi.stubEnv(key, value)
  expect(await worker.publish()).toBeNull()
})

it('refuses non-native or unpinned workers, ambiguous bindings, unsupported images and unsuitable hosts', async () => {
  const worker = node()
  for (const invalid of [
    { harnessId: 'ninoid-unknown', harnessVersion: '0.3.0-rc.4' },
    { sdkVersion: '0.0.1' },
    { imageId: 'latest' },
  ]) {
    expect(await worker.publish({ ...release, ...invalid })).toBeNull()
  }
  expect(worker.preflight).not.toHaveBeenCalled()
  worker.loaded.mockRejectedValueOnce(new Error('ambiguous'))
  expect(await worker.publish()).toBeNull()
  worker.preflight.mockRejectedValueOnce(new Error('missing image'))
  expect(await worker.publish()).toBeNull()
  worker.network.mockRejectedValueOnce(new Error('public network'))
  expect(await worker.publish()).toBeNull()
  worker.info.mockResolvedValueOnce(daemon + ' 2 1073741824')
  expect(await worker.publish()).toBeNull()
  worker.info.mockResolvedValueOnce('replacement 2 4294967296')
  await expect(worker.publish()).rejects.toThrow('daemon changed')
  expect(worker.clear).toHaveBeenCalledOnce()
})

it('issues a fresh, scoped credential digest for Studio placements only', () => {
  const host = randomUUID(),
    computer = randomUUID()
  const first = workerCredential(host, computer)
  const secret = runtimeCredential(first.token, computer, host)
  expect(first.studioCredentialHash).toBe(createHash('sha256').update(secret).digest('hex'))
  expect(Object.values(first)).not.toContain(secret)
  expect(workerCredential(host, computer).studioCredentialHash).not.toBe(first.studioCredentialHash)
  expect(workerCredential(host, null).studioCredentialHash).toBeNull()
})
