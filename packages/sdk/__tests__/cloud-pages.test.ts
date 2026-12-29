import { expect, it } from 'vitest'
import { ShadowPlatformClient } from '../src/platform'

it('uses separate cursors for inventories and hosting revisions', async () => {
  const paths: string[] = []
  const client = new ShadowPlatformClient('https://cloud.test', async (input) => {
    const url = new URL(String(input))
    paths.push(url.pathname + url.search)
    return Response.json({ next: null })
  })
  await client.listSandboxWorkspacesPage({ limit: 2, cursor: 'next /id' })
  await client.listHostingsPage()
  await client.getHostingPage('one', { limit: 50, cursor: 7 })
  await client.getComputerControlPage({ cursor: 'next' })
  expect(paths).toEqual([
    '/api/cloud/sandbox-workspaces?limit=2&cursor=next+%2Fid',
    '/api/cloud/hostings?limit=30',
    '/api/cloud/hostings/one?limit=50&cursor=7',
    '/api/cloud/computers?limit=30&cursor=next',
  ])
})

it('follows server continuations for existing whole-list methods', async () => {
  const client = new ShadowPlatformClient('https://cloud.test', async (input) => {
    const url = new URL(String(input))
    expect(url.searchParams.get('limit')).toBe('100')
    const next = url.searchParams.has('cursor')
    const rows = [{ id: next ? 'second' : 'first' }]
    if (url.pathname.endsWith('/computers'))
      return Response.json({ computers: rows, next: next ? null : 'id' })
    if (url.pathname.endsWith('/one'))
      return Response.json({ revisions: rows, next: next ? null : 4 })
    return Response.json({ items: rows, next: next ? null : 'page' })
  })
  const expected = [{ id: 'first' }, { id: 'second' }]
  expect(await client.listSandboxWorkspaces()).toEqual(expected)
  expect(await client.listHostings()).toEqual(expected)
  expect(await client.getComputerControl()).toEqual({ computers: expected })
  expect(await client.getHosting('one')).toEqual({ revisions: expected })
})

it('preserves first-page metadata and terminates on an explicit null', async () => {
  let queries = 0
  const client = new ShadowPlatformClient('https://cloud.test', async () =>
    Response.json(
      queries++ === 0
        ? { computers: [1], usage: { bytes: 4 }, next: 'page' }
        : { computers: [2], usage: { bytes: 8 }, next: null },
    ),
  )
  expect(await client.getComputerControl()).toEqual({ computers: [1, 2], usage: { bytes: 4 } })
  expect(queries).toBe(2)
})

it.each([
  [{ items: [1] }, 'CLOUD_CURSOR_INVALID'],
  [{ items: [1], next: 4 }, 'CLOUD_CURSOR_INVALID'],
  [{ items: [1], next: 'loop' }, 'CLOUD_CURSOR_INVALID'],
  [{ items: [], next: 'other' }, 'CLOUD_CURSOR_INVALID'],
  [{ items: null, next: null }, 'CLOUD_PAGE_INVALID'],
  [[1, 2], 'CLOUD_PAGE_INVALID'],
] as const)('rejects malformed inventory continuation %j', async (bad, message) => {
  let queries = 0
  const client = new ShadowPlatformClient('https://cloud.test', async () => {
    if (++queries > 2) throw new Error('unexpected retry')
    return Response.json(queries === 1 ? { items: [1], next: 'loop' } : bad)
  })
  await expect(client.listHostings()).rejects.toThrow(message)
  expect(queries).toBe(2)
})

it.each([
  '3',
  0,
  2.5,
  5,
  6,
  false,
])('requires decreasing integer revisions, received %j', async (cursor) => {
  let queries = 0
  const client = new ShadowPlatformClient('https://cloud.test', async () =>
    Response.json({ revisions: [{}], next: queries++ === 0 ? 5 : cursor }),
  )
  await expect(client.getHosting('one')).rejects.toThrow('CLOUD_CURSOR_INVALID')
  expect(queries).toBe(2)
})
