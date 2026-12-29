import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { accountSite, readAccountCookie } from '../src/middleware/platform-account'
import {
  accountProfilePatch,
  isPublicAvatar,
} from '../src/modules/identity/services/platform-account.service'
import {
  directoryInput,
  machineInput,
  messageInput,
  projectKey,
} from '../src/modules/projects/services/project-services'

it('bounds directory lookups and preserves literal user search terms', () => {
  expect(directoryInput.parse({})).toEqual({ after: '', q: '', limit: 100 })
  expect(
    directoryInput.parse({ limit: '25', q: '  开发_50%  ', selected: 'my:doc', after: 'x' }),
  ).toEqual({ limit: 25, q: '开发_50%', selected: 'my:doc', after: 'x' })
  for (const limit of ['', '-1', '+5', '1e2', '1.0', '101', '0'])
    expect(directoryInput.safeParse({ limit }).success).toBe(false)
  for (const selected of ['..', '/root', 'a'.repeat(129)])
    expect(directoryInput.safeParse({ selected }).success).toBe(false)
})

it('uses a single non-ambiguous site and cookie', () => {
  const { name } = accountSite('https://studio.example')!
  expect(name).toBe('__Host-shadow-session-token')
  expect(accountSite('http://127.0.0.1:3001')!.secure).toBe(false)
  for (const site of [
    'http://studio.example',
    'https://name@studio.example',
    'https://studio.example/',
    'https://studio.example?x=y',
  ])
    expect(() => accountSite(site)).toThrow()
  const credential = 'acc_' + 'X'.repeat(43)
  const pair = name + '=' + credential
  expect(readAccountCookie('theme=dark; ' + pair, name)).toBe(credential)
  for (const value of [
    pair + '; ' + pair,
    'x' + pair,
    pair + '=',
    pair + '%20',
    '',
    name + '=bad; ' + pair,
  ])
    expect(readAccountCookie(value, name)).toBeUndefined()
})
it('accepts only public creator properties, scoped avatar URLs and ordinary links', () => {
  const good = {
    handle: '  Alice-5 ',
    avatarUrl: '/api/v1/media/media-' + randomUUID() + '/thumbnail',
    links: [{ label: 'Site', url: 'https://example.test/' }],
  }
  expect(accountProfilePatch.parse(good).handle).toBe('alice-5')
  expect(isPublicAvatar(good.avatarUrl)).toBe(true)
  for (const value of [
    { role: 'admin' },
    { avatarUrl: '//other.test' },
    { links: [{ label: 'x', url: 'javascript:void(0)' }] },
    { handle: '../alice' },
    { tags: Array(21).fill('art') },
  ])
    expect(accountProfilePatch.safeParse({ ...good, ...value }).success).toBe(false)
})
it('rejects invalid keys, blank, oversized or attributed messages and implicit unlink', () => {
  const input = { clientId: randomUUID(), content: '  画布 1  ' }
  expect(messageInput.parse(input).content).toBe('画布 1')
  for (const value of [
    { clientId: 'x' },
    { authorId: randomUUID() },
    { content: '  ' },
    { content: 'x'.repeat(8001) },
    { content: 'x\0' },
  ])
    expect(messageInput.safeParse({ ...input, ...value }).success).toBe(false)
  for (const value of ['', '..', 'p/q', '%2f', 'a'.repeat(129)])
    expect(projectKey.safeParse(value).success).toBe(false)
  expect(machineInput.safeParse({}).success).toBe(false)
  expect(machineInput.safeParse({ computerId: null }).success).toBe(true)
})
