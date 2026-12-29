import { randomBytes, randomUUID } from 'node:crypto'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { computerEgress, egressArgs, startEgress } from '../src/lib/computer-egress'
import { sessionKey } from '../src/lib/workload-binding'
import {
  botToolRequest,
  computerToolPayload,
  toolAllowedForAccess,
} from '../src/modules/compute/services/computer-access.service'

it('requires an explicit owner, computer and dedicated public destination', () => {
  const grant = { id: randomUUID(), userId: randomUUID() }
  const policy = (ip: string) =>
    JSON.stringify({
      [grant.id]: { userId: grant.userId, destinations: { 'docs.example.com': ip }, bytes: 1024 },
    })
  expect(computerEgress(grant, '')).toBeUndefined()
  expect(computerEgress({ ...grant, userId: randomUUID() }, policy('1.1.1.1'))).toBeUndefined()
  expect(computerEgress({ ...grant, id: randomUUID() }, policy('1.1.1.1'))).toBeUndefined()
  expect(computerEgress(grant, policy('1.1.1.1'))?.bytes).toBe(1024)
  for (const ip of [
    '0.0.0.0',
    '127.1.2.3',
    '169.254.169.254',
    '100.64.0.1',
    '10.0.0.1',
    '172.18.0.9',
    '192.168.1.1',
    '::1',
    'localhost',
    '168.63.129.16',
  ])
    expect(() => computerEgress(grant, policy(ip))).toThrow()
})
it('keeps public HTTPS opt-in and never puts host policy into the guest', async () => {
  const grant = { id: randomUUID(), userId: randomUUID() }
  const opts = {
    mode: 'public-https',
    userId: grant.userId,
    denyCidrs: ['1.2.3.4/32'],
    denyDomains: ['admin.example.com'],
    bytes: 8192,
  }
  const encode = (overrides: Record<string, unknown> = {}) =>
    JSON.stringify({ [grant.id]: { ...opts, ...overrides } })
  const network = computerEgress(grant, encode())!
  const sibling = { id: randomUUID(), userId: randomUUID() }
  const combined = JSON.stringify({
    [grant.id]: opts,
    [sibling.id]: { ...opts, userId: sibling.userId, denyCidrs: [] },
  })
  expect(computerEgress(grant, combined)).toEqual(network)
  expect(() => computerEgress(sibling, combined)).toThrow()
  expect(computerEgress({ ...grant, id: randomUUID() }, combined)).toBeUndefined()
  expect(() => computerEgress(grant, '[]')).toThrow()
  expect(computerEgress({ ...grant, userId: randomUUID() }, encode())).toBeUndefined()
  expect(computerEgress({ ...grant, id: randomUUID() }, encode())).toBeUndefined()
  expect(egressArgs(undefined)).toEqual([])
  expect(egressArgs(network)).toEqual(
    expect.arrayContaining([
      'COMPUTER_PUBLIC_HTTPS=1',
      'https_proxy=http://127.0.0.1:3128',
      'HTTPS_PROXY=http://127.0.0.1:3128',
      'NO_PROXY=127.0.0.1,localhost,::1',
    ]),
  )
  for (const secret of [grant.id, grant.userId, '1.2.3.4', 'admin.example.com'])
    expect(egressArgs(network).join(' ')).not.toContain(secret)
  for (const change of [
    { mode: 'any' },
    { denyCidrs: [] },
    { denyCidrs: ['0.0.0.0/33'] },
    { denyCidrs: ['1.2.3.4'] },
    { bytes: 0 },
    { bytes: 2 ** 31 },
    { destinations: {} },
    { denyDomains: ['*.org'] },
    { denyCidrs: ['010.1.1.1/8'] },
    { port: 8443 },
  ]) {
    expect(() => computerEgress(grant, encode(change))).toThrow()
  }
  await expect(startEgress('never-start', network, () => false)).rejects.toThrow(/lease/)
})

it('derives isolated stable session keys and rejects readable secrets', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'worker-key-'))
  try {
    const file = join(dir, 'key')
    await writeFile(file, randomBytes(32), { mode: 0o600 })
    const id = 'a'.repeat(64)
    const key = await sessionKey(id, file)
    expect(key).toMatch(/^[0-9a-f]{64}$/)
    expect(await sessionKey(id, file)).toBe(key)
    expect(await sessionKey('b'.repeat(64), file)).not.toBe(key)
    expect(await sessionKey(id, '')).toBeUndefined()
    await expect(sessionKey(id, 'relative')).rejects.toThrow('Invalid')
    await writeFile(file, randomBytes(31))
    await expect(sessionKey(id, file)).rejects.toThrow('Unsafe')
    await writeFile(file, randomBytes(32))
    await chmod(file, 0o644)
    await expect(sessionKey(id, file)).rejects.toThrow('Unsafe')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
it('exposes only bounded page operations on the desktop', () => {
  const tab = 'A'.repeat(32)
  const input = { op: 'page', action: 'focus', tab, node: 5 }
  expect(toolAllowedForAccess(computerToolPayload.parse(input).op, 'workspace')).toBe(false)
  for (const change of [
    { action: 'evaluate' },
    { tab: undefined },
    { node: undefined },
    { action: 'tabs' },
    { script: 'x' },
  ]) {
    expect(computerToolPayload.safeParse({ ...input, ...change }).success).toBe(false)
    expect(
      botToolRequest.safeParse({
        ...input,
        ...change,
        turnId: randomUUID(),
        claimId: randomUUID(),
        generation: 1,
      }).success,
    ).toBe(false)
  }
})
it('requires desktop scope and valid turn proof for gestures', () => {
  for (const gesture of [
    { op: 'drag', toX: 25, toY: 40 },
    { op: 'scroll', steps: -3 },
    { op: 'move' },
    { op: 'click', count: 2 },
  ]) {
    const input = { ...gesture, x: 1, y: 2 }
    const { op } = computerToolPayload.parse(input)
    expect(toolAllowedForAccess(op, 'workspace')).toBe(false)
    expect(toolAllowedForAccess(op, 'desktop')).toBe(true)
    expect(botToolRequest.safeParse(input).success).toBe(false)
    expect(
      botToolRequest.safeParse({
        ...input,
        turnId: randomUUID(),
        claimId: randomUUID(),
        generation: 1,
      }).success,
    ).toBe(true)
  }
})
