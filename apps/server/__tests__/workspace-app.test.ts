import { expect, it } from 'vitest'
import { applicationZone, appPeers, promote } from '../src/lib/application-contract'
import { mergeTree } from '../src/modules/storage/services/shared-workspace.service'

const entry = (name: string, sha256: string) => ({ name, sha256, bytes: 1 })
it('merges disjoint writes and deletes without replacing newer files', () => {
  const a = entry('a', '1'),
    b = entry('b', '2'),
    c = entry('c', '3')
  expect(mergeTree([a, b], [a, c], [entry('a', '4'), b])).toMatchObject({
    entries: [entry('a', '4'), c],
    reload: true,
    conflicts: [],
  })
  expect(mergeTree([a], [], [entry('a', '4')])).toMatchObject({ changed: false, conflicts: ['a'] })
  const result = mergeTree([a], [entry('a', '2')], [entry('a', '3')])
  expect(result.entries).toEqual([
    entry('a', '3'),
    { bytes: 1, sha256: '2', name: expect.stringMatching(/^conflict-/) },
  ])
  expect(() => mergeTree([], [entry('a/b', '1')], [a])).toThrow()
})
it('only accepts a dedicated DNS suffix', () => {
  for (const bad of [
    'example',
    'a/.test',
    '*.example.com',
    'x.example:443',
    '127.0.0.1/',
    '127.0.0.1',
  ])
    expect(() => applicationZone(bad)).toThrow()
  expect(applicationZone('Apps.Example.org')).toBe('apps.example.org')
})

it('limits rollback history to five successful releases without duplicating health checks', () => {
  const release = (generation: number) => ({
    generation,
    revision: generation,
    entry: 'server.js',
    domain: 'app.test',
  })
  const history = [5, 4, 3, 2, 1].map(release)
  expect(promote(release(6), history, release(6))).toEqual(history)
  expect(promote(release(6), history, release(8))).toEqual([6, 5, 4, 3, 2].map(release))
})
it('limits peer routes to operator-defined loopback ports', () => {
  expect(appPeers('{"node-b":3721}').get('node-b')).toBe(3721)
  for (const invalid of ['{"bad/node":3721}', '{"b":22}', '{"b":"https://test"}'])
    expect(() => appPeers(invalid)).toThrow()
})

it('detects entry types and binds encrypted variables to the owning computer', async () => {
  const { appEntry, publishApp, customDomain } = await import('../src/lib/application-contract')
  const { openEnv, redactLog, updateEnv } = await import('../src/lib/application-env')
  const { checkProof } = await import(
    '../src/modules/applications/services/application-domain.service'
  )
  const { vi } = await import('vitest')
  vi.stubEnv('SHADOW_APP_ENV_KEY', '5b'.repeat(32))
  try {
    const box = updateEnv('one', null, { API_TOKEN: 'private-value' })
    expect(JSON.stringify(box)).not.toContain('private-value')
    expect(() => openEnv('two', box)).toThrow()
    expect(redactLog('log private-value', openEnv('one', box))).toBe('log [redacted]')
    expect(updateEnv('one', box, { API_TOKEN: null })).toBeNull()
    for (const key of ['PATH', 'NODE_OPTIONS', 'LD_PRELOAD', 'PYTHONPATH', 'SHADOW_APP_ENV_KEY']) {
      expect(
        publishApp.safeParse({ generation: 0, revision: 1, env: { [key]: 'unsafe' } }).success,
      ).toBe(false)
    }
    expect(appEntry([{ name: 'app.py' }], 'auto')).toBe('app.py')
    expect(appEntry([{ name: 'package.json' }], 'auto')).toBe('dist/index.html')
    expect(appEntry([{ name: 'other' }], 'auto')).toBeUndefined()
    expect(customDomain('Site.Example.Net', 'apps.test', 'example.net')).toBe('site.example.net')
    for (const bad of [
      'example.net',
      'evil-example.net',
      'a.apps.test',
      '127.0.0.1',
      'localhost',
      'x.example.net:443',
    ])
      expect(() => customDomain(bad, 'apps.test', 'example.net')).toThrow()
    expect(
      await checkProof('site.example.net', 'shadow=mine', async () => [['shadow=', 'mine']]),
    ).toBe(true)
    expect(
      await checkProof('site.example.net', 'shadow=mine', async () => [['shadow=foreign']]),
    ).toBe(false)
  } finally {
    vi.unstubAllEnvs()
  }
})
