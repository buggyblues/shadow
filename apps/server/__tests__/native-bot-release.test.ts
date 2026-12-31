import { createHash, createHmac, randomUUID } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { nativeAction } from '../src/modules/agents/routes/studio-bot-control.handler'
import { harnessCatalog } from '../src/lib/harness-contract'
import { nativeModelCredential, studioReleases } from '../src/lib/project-agent'

afterEach(() => vi.unstubAllEnvs())
it('separates selectable drivers from same-driver rollouts and private catalog entries', () => {
  const imageId = 'sha256:' + 'a'.repeat(64)
  const release = {
    releaseId: 'current',
    harnessId: 'ninoid-opencode',
    harnessVersion: '2.6.7',
    sdkVersion: '0.1.41',
    imageId,
  }
  const catalog = harnessCatalog(
    JSON.stringify([
      release,
      { ...release, releaseId: 'next', imageId: 'sha256:' + 'b'.repeat(64) },
      { ...release, releaseId: 'unlisted' },
      { ...release, releaseId: 'codex1', harnessId: 'ninoid-codex', harnessVersion: '0.180.0' },
      { ...release, releaseId: 'wrong', harnessId: 'ninoid-codex' },
      { ...release, releaseId: 'different', harnessId: 'ninoid-claude', harnessVersion: '2.1.358' },
    ]),
  )
  vi.stubEnv('SHADOW_AGENT_RELEASE', 'current')
  vi.stubEnv('SHADOW_AGENT_MODEL', 'openai/local')
  vi.stubEnv('SHADOW_NATIVE_DRIVERS', undefined)
  vi.stubEnv('SHADOW_NATIVE_ROLLOUTS', 'next,codex1,garbage')
  const options = () => studioReleases(catalog).map((x) => [x.release.releaseId, x.selectable])
  expect(options()).toEqual([
    ['current', true],
    ['next', false],
  ])
  vi.stubEnv('SHADOW_NATIVE_DRIVERS', 'next,codex1,wrong,different')
  expect(options()).toEqual([
    ['current', true],
    ['codex1', true],
    ['different', true],
    ['next', false],
  ])
  vi.stubEnv('SHADOW_AGENT_RELEASE', 'unknown')
  expect(options()).toEqual([
    ['next', true],
    ['codex1', true],
    ['different', true],
  ])
})

it('signs the runtime digest and exact model without exposing the lease to inference', () => {
  const model = 'openai/local',
    runtime = randomUUID(),
    key = '9'.repeat(64)
  const hash = createHash('sha256').update(runtime).digest('hex')
  const signature = createHmac('sha256', Buffer.from(key, 'hex'))
    .update('ninoid-native-v1/' + hash + '/' + model)
    .digest('hex')
  expect(nativeModelCredential(model, runtime, key)).toBe('nm1_' + hash + '_' + signature)
  expect(nativeModelCredential(model, randomUUID(), key)).not.toBe(
    nativeModelCredential(model, runtime, key),
  )
  expect(nativeModelCredential(model + '2', runtime, key)).not.toBe(
    nativeModelCredential(model, runtime, key),
  )
  vi.stubEnv('SHADOW_AGENT_MODEL_KEY', 'legacy')
  vi.stubEnv('SHADOW_NATIVE_MODEL_SIGNING_KEY', undefined)
  expect(nativeModelCredential(model, runtime)).toBeUndefined()
  expect(nativeModelCredential(model, runtime, 'bad')).toBeUndefined()
  for (const target of ['anthropic/other', 'gemini/gemini-flash']) {
    expect(nativeModelCredential(target, runtime, key)).toMatch(/^nm1_[a-f0-9]{64}_[a-f0-9]{64}$/)
  }
  for (const target of ['missing/other', 'openai/../other', 'gemini/', 'anthropic/a/b'])
    expect(nativeModelCredential(target, runtime, key)).toBeUndefined()
})

it('accepts only fenced operations without image, network, tool or pricing overrides', () => {
  const base = { intent: randomUUID(), generation: 1 }
  for (const input of [
    { action: 'drain' },
    { action: 'start' },
    { action: 'publish', releaseId: 'r-42' },
    { action: 'rollback', revision: 2 },
  ]) {
    expect(nativeAction.safeParse({ ...input, ...base }).success).toBe(true)
    for (const bad of [
      { image: 'untrusted' },
      { model: 'other' },
      { command: 'untrusted' },
      { computerAccess: 'desktop' },
      { userId: randomUUID() },
      { price: 0 },
      { generation: 0 },
      { generation: 2 ** 31 },
      { intent: 'x' },
    ])
      expect(nativeAction.safeParse({ ...input, ...base, ...bad }).success).toBe(false)
  }
  for (const item of [
    { action: 'rollback', revision: 0 },
    { action: 'publish', releaseId: 'registry/image' },
    { action: 'start', releaseId: 'r1' },
  ])
    expect(nativeAction.safeParse({ ...base, ...item }).success).toBe(false)
})
