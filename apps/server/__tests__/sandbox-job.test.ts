import { describe, expect, it } from 'vitest'

process.env.JWT_SECRET ??= 'test-sandbox-only'
const { submitSchema } = await import('../src/lib/sandbox-contract')
describe('sandbox input', () => {
  const request = { task: 'text-stats', input: 'hello' }
  it('normalizes defaults', () =>
    expect(submitSchema.parse(request)).toEqual({ ...request, timeoutSeconds: 30 }))
  it.each([
    { command: 'whoami' },
    { image: 'custom' },
    { task: 'shell' },
    { input: '\0' },
    { input: '你'.repeat(11000) },
    { timeoutSeconds: 301 },
    { timeoutSeconds: 0 },
  ])('rejects restricted or invalid input', (extra) => {
    expect(submitSchema.safeParse({ ...request, ...extra }).success).toBe(false)
  })
})

it.each([
  { outputs: ['../escape'] },
  { outputs: ['/etc/passwd'] },
  { outputs: ['a', 'a'] },
  {
    files: [
      { name: 'a', content: 'x'.repeat(20000) },
      { name: 'b', content: 'x'.repeat(20000) },
    ],
  },
  { files: [{ name: './../main.py', content: '' }] },
  { outputs: Array.from({ length: 9 }, (_, i) => String(i)) },
])('rejects unsafe workspace requests', (extra) => {
  expect(submitSchema.safeParse({ task: 'python', input: '', ...extra }).success).toBe(false)
})

it('rejects ambiguous workspace inputs and empty writes', () => {
  const workspace = { workspaceId: '00000000-0000-4000-8000-000000000001', revision: 1 }
  const job = { task: 'node', input: '', workspace }
  expect(submitSchema.parse(job)).toMatchObject({ workspace: { writeBack: false } })
  expect(submitSchema.safeParse({ ...job, files: [{ name: 'input', content: '' }] }).success).toBe(
    false,
  )
  expect(
    submitSchema.safeParse({ ...job, workspace: { ...workspace, writeBack: true } }).success,
  ).toBe(false)
})

it('counts replaced files only once and enforces the merged snapshot limit', async () => {
  const { mergeFiles } = await import('../src/lib/sandbox-contract')
  const full = [{ name: 'a', content: 'x'.repeat(32768) }]
  expect(mergeFiles(full, full).success).toBe(true)
  expect(mergeFiles(full, [{ name: 'b', content: 'x' }]).success).toBe(false)
})

it('keeps inline mode explicit and rejects invalid manifest configuration', async () => {
  const { decodeSnapshot, encodeSnapshot, WorkspaceStorageError } = await import(
    '../src/lib/workspace-objects'
  )
  const original = process.env.SHADOW_WORKSPACE_BUCKET
  try {
    delete process.env.SHADOW_WORKSPACE_BUCKET
    expect(await encodeSnapshot('user', [])).toEqual({ files: [], manifest: null })
    await expect(encodeSnapshot('user', [], true)).rejects.toThrow(WorkspaceStorageError)
    await expect(
      decodeSnapshot('user', { version: 1, bucket: 'private', entries: [] }),
    ).rejects.toThrow(WorkspaceStorageError)
    process.env.SHADOW_WORKSPACE_BUCKET = process.env.MINIO_BUCKET ?? 'shadow'
    await expect(encodeSnapshot('user', [])).rejects.toThrow(WorkspaceStorageError)
  } finally {
    if (original === undefined) delete process.env.SHADOW_WORKSPACE_BUCKET
    else process.env.SHADOW_WORKSPACE_BUCKET = original
  }
})

it('accepts nested Unicode files and rejects traversal, duplicates and file/directory collisions', async () => {
  expect(
    submitSchema.safeParse({
      task: 'python',
      input: '',
      files: [{ name: '.main.py', content: 'kept' }],
    }).success,
  ).toBe(true)
  const { validTree } = await import('../src/lib/workspace-limits')
  expect(
    validTree(Array.from({ length: 20 }, (_, i) => ({ name: '图片/场景 ' + i + '/input.bin' }))),
  ).toBe(true)
  expect(
    validTree([
      { name: '.github/workflows/build.yml' },
      { name: '.gitignore' },
      { name: '@scope/README (1).md' },
    ]),
  ).toBe(true)
  for (const path of [
    '.',
    '..',
    'a/..',
    'a/b.',
    '...',
    'a/.',
    '/absolute',
    'x/../a',
    'x/./b',
    'a//b',
    'a\\b',
    'a/',
    'c:drive',
    'a\u0000b',
    'a'.repeat(256),
  ]) {
    expect(validTree([{ name: path }])).toBe(false)
  }
  expect(validTree([{ name: 'x/y' }, { name: 'x' }])).toBe(false)
  expect(validTree([{ name: 'z' }, { name: 'z' }])).toBe(false)
})

it('caps the daemon watchdog even if a host clock moves backwards', async () => {
  const { sandboxBudget } = await import('../src/lib/docker-sandbox-runner')
  expect(sandboxBudget()).toBe('300000')
  expect(sandboxBudget(300001)).toBe('300000')
  expect(sandboxBudget(10.2)).toBe('11')
  for (const ms of [0, -1, Infinity, NaN]) expect(() => sandboxBudget(ms)).toThrow()
})

it('reserves the largest admissible output within each owner budget', async () => {
  const { canQueueSandbox, sandboxLimits: l } = await import('../src/lib/sandbox-contract')
  expect(canQueueSandbox(0, l.outputBytes - l.codeReserve, 'python')).toBe(true)
  expect(canQueueSandbox(0, l.outputBytes - l.codeReserve + 1, 'node')).toBe(false)
  expect(canQueueSandbox(0, l.outputBytes - l.statsReserve, 'text-stats')).toBe(true)
  expect(canQueueSandbox(l.pendingPerOwner, 0, 'text-stats')).toBe(false)
})
