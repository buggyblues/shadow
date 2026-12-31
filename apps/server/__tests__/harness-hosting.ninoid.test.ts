import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { workerNetwork } from '../src/lib/harness-docker'
import { bindingDigest, selectBinding, volumeIdentity } from '../src/lib/workload-binding'

const release = {
  releaseId: 'v1',
  imageId: 'sha256:' + '1'.repeat(64),
  sdkVersion: '0.1.41',
  harnessId: 'ninoid-deepseek',
  harnessVersion: '0.3.0-rc.4',
}
const b = {
  provider: 'deepseek-harness' as const,
  hostingId: randomUUID(),
  userId: randomUUID(),
  workspaceId: randomUUID(),
  revision: 1,
  visibilityScope: 'project/example',
  project: 'example',
  agentId: 'bot',
  url: 'https://studio.example.org',
  network: 'shadow-ninoid-example',
  model: 'example',
  apiKey: 'model-secret',
  agentToken: 'bot-secret',
  releaseId: release.releaseId,
  imageId: release.imageId,
}
const parse = (...values: unknown[]) =>
  selectBinding(JSON.stringify(values), b.hostingId, b.userId, release)
it('requires an unambiguous operator grant pinned to the owner, image and origin', () => {
  expect(parse(b)).toEqual(b)
  expect(() => parse(b, b)).toThrow()
  expect(() => parse(b, { ...b, hostingId: randomUUID() })).toThrow()
  expect(parse(b, { ...b, releaseId: 'other-release' })).toEqual(b)
  for (const override of [
    { userId: randomUUID() },
    { hostingId: randomUUID() },
    { imageId: 'sha256:' + '2'.repeat(64) },
    { releaseId: 'v2' },
    { network: 'host' },
    { url: 'http://example.org' },
    { url: 'https://user:secret@example.org' },
    { env: { PATH: 'unsafe' } },
  ]) {
    expect(() => parse({ ...b, ...override })).toThrow()
  }
})
it('binds OpenCode only to a pinned model, HTTPS proxy and matching worker', () => {
  const oc = { ...release, harnessId: 'ninoid-opencode', harnessVersion: '2.6.7' }
  const grant = {
    ...b,
    provider: 'opencode',
    model: 'openai/gpt-5.4-mini',
    modelBaseUrl: 'https://shadow-agent.test:8443/v1',
    apiKey: randomUUID(),
  }
  const select = (changes: object) =>
    selectBinding(JSON.stringify([{ ...grant, ...changes }]), b.hostingId, b.userId, oc)
  expect(select({})).toEqual(grant)
  expect(() => parse(grant)).toThrow()
  expect(() => parse({ ...b, model: grant.model })).toThrow()
  for (const apiKey of ['too-short', 'x'.repeat(257), 'sk-' + randomUUID(), '!' + randomUUID()]) {
    expect(() => select({ apiKey })).toThrow()
  }
  for (const model of [
    'example',
    'openai/',
    'other/gpt',
    'openai/../x',
    'openai/gpt?key',
    'openai/gpt\n',
    'openai/' + 'x'.repeat(129),
  ]) {
    expect(() => select({ model })).toThrow()
  }
  for (const modelBaseUrl of [
    undefined,
    'http://shadow-agent.test/v1',
    'https://shadow-agent.test/v2',
    'https://user:secret@shadow-agent.test/v1',
    'https://shadow-agent.test/v1?q=1',
    'https://shadow-agent.test/v1#x',
  ]) {
    expect(() => select({ modelBaseUrl })).toThrow()
  }
  expect(() =>
    select({ provider: 'deepseek-harness', model: 'example', modelBaseUrl: undefined }),
  ).toThrow()
  expect(() => select({ provider: 'other' })).toThrow()
})

it.each([
  ['codex', '0.180.0', 'openai/gpt', 'anthropic/sonnet'],
  ['claude', '2.1.358', 'anthropic/sonnet', 'openai/gpt'],
] as const)('pins %s release, model family and network', async (provider, harnessVersion, model, wrong) => {
  const pin = { ...release, harnessId: `ninoid-${provider}`, harnessVersion }
  const config = {
    ...b,
    provider,
    model,
    modelBaseUrl: 'https://proxy.test/v1',
    apiKey: randomUUID(),
  }
  const select = (m: string, version: string) =>
    selectBinding(JSON.stringify([{ ...config, model: m }]), b.hostingId, b.userId, {
      ...pin,
      harnessVersion: version,
    })
  expect(select(model, harnessVersion)).toEqual(config)
  expect(() => select(wrong, harnessVersion)).toThrow()
  expect(() => select(model, '0.0.0')).toThrow()
  await expect(
    workerNetwork(config, async () => JSON.stringify([b.network, 'a'.repeat(64), false])),
  ).rejects.toThrow('internal network')
})
it('checks the exact internal network at placement and pins OpenCode to an immutable ID', async () => {
  const network = b.network
  const id = 'a'.repeat(64)
  const resolve = (payload: unknown[]) =>
    workerNetwork({ studio: true, network }, async (...args) => {
      expect(args.slice(0, 3)).toEqual(['network', 'inspect', '--format'])
      expect(args.at(-1)).toBe(network)
      return JSON.stringify(payload)
    })
  await expect(resolve([network, id, true])).resolves.toBe(id)
  const current = 'shadow-workload-example'
  await expect(
    workerNetwork({ studio: true, network: current }, async () =>
      JSON.stringify([current, id, true]),
    ),
  ).resolves.toBe(id)
  for (const metadata of [
    [network, id, false],
    [network, id, 'true'],
    [network, id],
    ['other', id, true],
    [network, 'short', true],
  ]) {
    await expect(resolve(metadata)).rejects.toThrow()
  }
  await expect(
    workerNetwork({ studio: true, network: 'host' }, async () =>
      JSON.stringify(['host', id, true]),
    ),
  ).rejects.toThrow()
  await expect(workerNetwork(b, async () => JSON.stringify([network, id, false]))).resolves.toBe(
    network,
  )
})

it('does not echo malformed operator credentials in binding errors', () => {
  const raw = '[{"apiKey":"private-operator-token" INVALID}]'
  expect(() => selectBinding(raw, b.hostingId, b.userId, release)).toThrow(
    /^Invalid Ninoid bindings$/,
  )
})

it('keeps work on credential rotation but fences changed scopes and revisions', () => {
  const rotated = { ...b, apiKey: 'new' }
  expect(volumeIdentity(rotated)).toBe(volumeIdentity(b))
  expect(bindingDigest(rotated)).not.toBe(bindingDigest(b))
  for (const patch of [
    { userId: randomUUID() },
    { workspaceId: randomUUID() },
    { revision: 2 },
    { agentId: 'different' },
    { visibilityScope: 'private/example' },
  ])
    expect(volumeIdentity({ ...b, ...patch })).not.toBe(volumeIdentity(b))
})

it('uploads only new content across renames, deletions and duplicate files', async () => {
  const { changedObjects } = await import(
    '../src/modules/agents/services/harness-checkpoint.service'
  )
  const old = { name: 'before', bytes: 1, sha256: 'a'.repeat(64) }
  const added = { name: 'new', bytes: 1, sha256: 'b'.repeat(64) }
  expect(
    changedObjects([{ ...old, name: 'after' }, added, { ...added, name: 'copy' }], [old]),
  ).toEqual([added])
  expect(changedObjects([], [old])).toEqual([])
})

it('checks paths within each scope root without reducing the sandbox depth limit', async () => {
  const { validCheckpointTree } = await import('../src/lib/workspace-objects')
  expect(
    validCheckpointTree([
      { name: 'project/.github/workflows/build.yml' },
      { name: 'project/.gitignore' },
    ]),
  ).toBe(true)
  const path = Array(32).fill('a').join('/')
  expect(validCheckpointTree([{ name: 'project/' + path }, { name: 'memory/' + path }])).toBe(true)
  for (const name of [
    'project/' + path + '/a',
    'home/credentials',
    'memory/../project/file',
    'plugins/',
    'project/.ssh/id',
  ])
    expect(validCheckpointTree([{ name }])).toBe(false)
})
