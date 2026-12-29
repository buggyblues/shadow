import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { createTrigger, triggerReceipt } from '../src/lib/agent-triggers'
import { agentHarness, approved, harnessCatalog } from '../src/lib/harness-contract'
import {
  agentRelease,
  matchesCredential,
  runtimeCredential,
  turnEvent,
  turnInput,
} from '../src/lib/project-agent'

it('binds an agent credential to exactly one worker lease, project and hosting', () => {
  const lease = randomUUID(),
    project = randomUUID(),
    host = randomUUID()
  const token = runtimeCredential(lease, project, host)
  expect(matchesCredential(token, runtimeCredential(lease, project, host))).toBe(true)
  for (const other of [
    lease,
    token + '0',
    runtimeCredential(randomUUID(), project, host),
    runtimeCredential(lease, randomUUID(), host),
    runtimeCredential(lease, project, randomUUID()),
  ])
    expect(matchesCredential(other, token)).toBe(false)
})
it('refuses unsafe project input and non Ninoid runtime releases', () => {
  const input = { text: '写入 README', clientId: randomUUID(), revision: 1 }
  expect(turnInput.safeParse(input).success).toBe(true)
  for (const text of [' ', 'x'.repeat(8193), 'bad\0file', '\ud800'])
    expect(turnInput.safeParse({ ...input, text }).success).toBe(false)
  expect(turnInput.safeParse({ ...input, apiKey: 'secret' }).success).toBe(false)
  expect(
    turnEvent.safeParse({ generation: 1, claimId: randomUUID(), eventSeq: 0, status: 'completed' })
      .success,
  ).toBe(false)
  const catalog = harnessCatalog(
    JSON.stringify([
      {
        releaseId: 'r',
        harnessId: 'probe',
        harnessVersion: '0.3.0-rc.4',
        sdkVersion: '0.1.41',
        imageId: 'sha256:' + 'a'.repeat(64),
      },
    ]),
  )
  expect(agentRelease(catalog, 'r')).toBeUndefined()
})

it('pins managed providers by exact release, version, SDK and immutable image', () => {
  const oc = {
    releaseId: 'oc',
    harnessId: 'ninoid-opencode',
    harnessVersion: '2.6.7',
    sdkVersion: '0.1.41',
    imageId: 'sha256:' + 'b'.repeat(64),
  }
  const catalog = harnessCatalog(JSON.stringify([oc]))
  expect(agentHarness(agentRelease(catalog, 'oc'))).toEqual({
    id: 'opencode',
    version: '2.6.7',
    releaseId: 'oc',
    standalone: false,
  })
  expect(agentRelease(catalog, 'other')).toBeUndefined()
  expect(approved(catalog, { ...oc, imageId: 'sha256:' + 'a'.repeat(64) })).toBe(false)
  for (const patch of [
    { harnessId: 'ninoid-custom' },
    { harnessVersion: '2.6.8' },
    { sdkVersion: '0.1.42' },
    { imageId: 'latest' },
    { releaseId: 'other' },
    { model: 'unapproved' },
  ]) {
    const candidate = { ...oc, ...patch }
    const bad = new Map([['oc', candidate]])
    expect(agentRelease(bad, 'oc')).toBeUndefined()
    expect(approved(bad, candidate)).toBe(false)
  }
})

it('namespaces trigger receipts and rejects arbitrary webhook instructions or tight loops', () => {
  const key = randomUUID(),
    event = randomUUID()
  expect(triggerReceipt(key, event)).toBe(triggerReceipt(key, event))
  expect(triggerReceipt(key, event)).not.toBe(triggerReceipt(randomUUID(), event))
  expect(
    createTrigger.safeParse({ kind: 'schedule', prompt: 'test', intervalMinutes: 4 }).success,
  ).toBe(false)
  expect(
    createTrigger.safeParse({ kind: 'webhook', prompt: 'test', model: 'inject' }).success,
  ).toBe(false)
  expect(createTrigger.safeParse({ kind: 'im', channelId: key, prompt: 'test' }).success).toBe(
    false,
  )
})
