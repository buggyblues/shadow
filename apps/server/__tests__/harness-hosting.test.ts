import { describe, expect, it } from 'vitest'
import {
  agentProvider,
  approved,
  createHosting,
  harnessCatalog,
  hostingAction,
  studioProvider,
} from '../src/lib/harness-contract'

const release = {
  releaseId: 'demo',
  harnessId: 'sample',
  harnessVersion: '1',
  sdkVersion: '1',
  imageId: 'sha256:' + 'a'.repeat(64),
}
describe('hosting catalog', () => {
  it('uses the same approved drivers in Studio and rejects unreviewed names', () => {
    expect(agentProvider.parse('deepseek-harness')).toBe('deepseek-harness')
    for (const name of ['opencode', 'claude', 'codex', 'deepseek-harness', 'antigravity'])
      expect(studioProvider(name)).toBe(true)
    for (const id of ['unknown', '__proto__', 'constructor', 'toString', undefined]) {
      expect(agentProvider.safeParse(id).success).toBe(false)
      expect(studioProvider(id)).toBe(false)
    }
  })
  it('pins every release field', () => {
    const catalog = harnessCatalog(JSON.stringify([release]))
    expect(approved(catalog, release)).toBe(true)
    expect(approved(catalog, { ...release, imageId: 'sha256:' + 'b'.repeat(64) })).toBe(false)
    expect(approved(catalog, { ...release, sdkVersion: '2' })).toBe(false)
    expect(() => harnessCatalog(JSON.stringify([release, release]))).toThrow()
    expect(() => harnessCatalog(JSON.stringify([{ ...release, imageId: 'node:latest' }]))).toThrow()
  })
  it('rejects user infrastructure overrides and unfenced actions', () => {
    for (const key of ['imageId', 'env', 'command', 'token', 'network'])
      expect(
        createHosting.safeParse({ name: 'demo', releaseId: 'demo', [key]: 'override' }).success,
      ).toBe(false)
    expect(hostingAction.safeParse({ action: 'start' }).success).toBe(false)
    expect(hostingAction.safeParse({ action: 'rollback', generation: 2 }).success).toBe(false)
  })
})
