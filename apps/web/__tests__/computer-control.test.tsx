/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { ComputerControl } from '../src/components/computers/computer-control'
import { DelegateMessage } from '../src/components/computers/project-triggers'

const request = vi.fn()
vi.mock('../src/lib/api', () => ({
  fetchApi: (...args: unknown[]) => request(...args),
  ApiError: class extends Error {},
}))
vi.mock('../src/stores/auth.store', () => ({ useAuthStore: () => 'user' }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

it('runs against the displayed workspace head and sleeps the observed hosting generation', async () => {
  const user = userEvent.setup()
  const workspace = { name: 'Demo', revision: 5, workspaceId: 'workspace' }
  request.mockImplementation(async (path: string, options?: RequestInit) => {
    if (options) return {}
    if (path.startsWith('/api/cloud/sandbox-workspaces?')) return [workspace]
    return {
      canHost: true,
      canRunCode: true,
      releases: ['nino'],
      usage: { bytes: 12, quota: 100 },
      computers: [
        {
          id: 'computer',
          workspace,
          jobs: [],
          hosting: {
            id: 'host',
            releaseId: 'nino',
            generation: 9,
            desired: 'running',
            status: 'starting',
            placement: 'recovering',
          },
        },
      ],
    }
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const ui = render(
    <QueryClientProvider client={client}>
      <ComputerControl />
    </QueryClientProvider>,
  )
  await screen.findByText('Demo')
  expect(screen.getByText(/control.recovering/)).toBeTruthy()
  await user.click(screen.getByText('control.sleep'))
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      '/api/cloud/computers/computer/actions',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ action: 'sleep', generation: 9 }),
      }),
    ),
  )
  await user.click(screen.getByText('studioCloud.sandbox'))
  await user.type(screen.getByPlaceholderText('control.input'), 'console.log(1)')
  await user.click(screen.getByText('control.run'))
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      '/api/cloud/sandbox-jobs',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          task: 'node',
          input: 'console.log(1)',
          workspace: { workspaceId: 'workspace', revision: 5, writeBack: false },
        }),
      }),
    ),
  )
  ui.unmount()
  client.clear()
})

it('edits stopped resources, wakes a sleeping machine and requires explicit destruction confirmation', async () => {
  const user = userEvent.setup()
  const view = {
    canHost: true,
    canRunCode: false,
    releases: [],
    usage: { bytes: 0, quota: 100 },
    computers: [
      {
        id: 'machine',
        workspace: { name: 'Stopped', workspaceId: 'ws', revision: 1 },
        jobs: [],
        hosting: {
          generation: 8,
          sleeping: true,
          desired: 'stopped',
          status: 'stopped',
          placement: 'stopped',
          spec: { cpu: 2, memoryMiB: 1536, diskMiB: 512, idleMinutes: 0 },
        },
      },
    ],
  }
  const actions: unknown[] = []
  request.mockImplementation(async (path: string, options?: RequestInit) => {
    if (options) {
      actions.push(JSON.parse(String(options.body)))
      return {}
    }
    return path.startsWith('/api/cloud/sandbox-workspaces?') ? [] : view
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const ui = render(
    <QueryClientProvider client={client}>
      <ComputerControl />
    </QueryClientProvider>,
  )
  await user.click(await screen.findByText('control.resize'))
  const cpu = screen.getByLabelText('control.cpu')
  await user.clear(cpu)
  await user.type(cpu, '4')
  await user.click(screen.getByText('common.save'))
  await waitFor(() =>
    expect(actions).toContainEqual({
      generation: 8,
      action: 'resize',
      spec: { cpu: 4, memoryMiB: 1536, diskMiB: 512, idleMinutes: 0 },
    }),
  )
  await user.click(screen.getByText('common.cancel'))
  await user.click(screen.getByText('control.wake'))
  await waitFor(() => expect(actions).toContainEqual({ generation: 8, action: 'wake' }))
  await user.click(screen.getByText('control.destroy'))
  expect(actions).toHaveLength(2)
  await user.click(screen.getByText('control.destroyNow'))
  await waitFor(() => expect(actions).toContainEqual({ generation: 8, action: 'destroy' }))
  ui.unmount()
  client.clear()
})

it('requires confirmation before publishing the displayed revision and pins its app generation', async () => {
  const user = userEvent.setup()
  const workspace = { name: 'Project', revision: 4, workspaceId: 'workspace' }
  const view = {
    canPublish: true,
    canHost: false,
    canRunCode: true,
    releases: [],
    usage: { bytes: 1, quota: 100 },
    computers: [{ id: 'machine', workspace, jobs: [], hosting: null, app: null, appGeneration: 3 }],
  }
  const writes: unknown[] = []
  request.mockImplementation(async (path: string, opts?: RequestInit) => {
    if (opts) {
      writes.push([path, opts.method, JSON.parse(String(opts.body))])
      return {}
    }
    return path.startsWith('/api/cloud/sandbox-workspaces?') ? [workspace] : view
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const ui = render(
    <QueryClientProvider client={client}>
      <ComputerControl />
    </QueryClientProvider>,
  )
  await user.click(await screen.findByText('studioCloud.publish'))
  await user.click(await screen.findByText('hosted.publish'))
  expect(writes).toHaveLength(0)
  await user.click(screen.getByText('hosted.confirm'))
  await waitFor(() =>
    expect(writes).toEqual([
      ['/api/cloud/computers/machine/app', 'PUT', { generation: 3, revision: 4, entry: 'auto' }],
    ]),
  )
  await user.click(screen.getByText('studioCloud.sandbox'))
  await user.type(screen.getByPlaceholderText('control.input'), 'test')
  await user.type(screen.getByPlaceholderText('hosted.outputs'), 'out.txt')
  await user.click(screen.getByText('control.run'))
  await waitFor(() =>
    expect(writes[1]).toMatchObject([
      '/api/cloud/sandbox-jobs',
      'POST',
      { workspace: { revision: 4, writeBack: true }, outputs: ['out.txt'] },
    ]),
  )
  ui.unmount()
  client.clear()
})

it('shows logs and confirms a rollback against the displayed generation', async () => {
  const user = userEvent.setup()
  const workspace = { workspaceId: 'w', name: 'App', revision: 4 }
  const active = { generation: 3, entry: 'index.js', revision: 2, domain: 'app.example.org' }
  const view = {
    canPublish: true,
    canHost: false,
    releases: [],
    usage: { bytes: 0, quota: 100 },
    computers: [
      {
        id: 'app',
        appGeneration: 4,
        workspace,
        jobs: [],
        hosting: null,
        app: { ...active, active, revision: 4, failed: true, ready: true, history: [] },
      },
    ],
  }
  const writes: unknown[] = []
  request.mockImplementation(async (path: string, options?: RequestInit) => {
    if (options) {
      writes.push(JSON.parse(String(options.body)))
      return {}
    }
    if (path.endsWith('/app/logs'))
      return {
        logs: [{ generation: 4, updatedAt: new Date().toISOString(), output: 'boot error' }],
      }
    return path.startsWith('/api/cloud/sandbox-workspaces?') ? [workspace] : view
  })
  const client = new QueryClient()
  const ui = render(
    <QueryClientProvider client={client}>
      <ComputerControl />
    </QueryClientProvider>,
  )
  await user.click(await screen.findByText('studioCloud.publish'))
  await user.click(await screen.findByText('hosted.logs'))
  await screen.findByText(/boot error/)
  await user.click(screen.getByText('hosted.rollback'))
  expect(writes).toEqual([])
  await user.click(screen.getByText('hosted.confirmRollback'))
  await waitFor(() => expect(writes).toEqual([{ generation: 4, rollbackTo: 3 }]))
  ui.unmount()
  client.clear()
})

it('restores a historical workspace while stopped only on explicit confirmation', async () => {
  const user = userEvent.setup()
  const workspace = {
    workspaceId: 'w',
    name: 'History',
    revision: 4,
    createdAt: new Date().toISOString(),
  }
  const writes: unknown[] = []
  request.mockImplementation(async (path: string, options?: RequestInit) => {
    if (options) {
      writes.push([path, JSON.parse(String(options.body))])
      return {}
    }
    if (path.endsWith('/history'))
      return { items: [workspace, { ...workspace, revision: 2 }], next: null }
    if (path.includes('?revision='))
      return { ...workspace, files: [{ name: '.settings', content: 'test' }], objects: [] }
    if (path.startsWith('/api/cloud/sandbox-workspaces?')) return [workspace]
    return {
      canHost: false,
      releases: [],
      usage: { bytes: 1, quota: 100 },
      computers: [
        { id: 'machine', workspace, jobs: [], hosting: null, app: null, appGeneration: 0 },
      ],
    }
  })
  const client = new QueryClient()
  const ui = render(
    <QueryClientProvider client={client}>
      <ComputerControl />
    </QueryClientProvider>,
  )
  await user.click(await screen.findByText('studioCloud.history'))
  await screen.findByText(/v2 ·/)
  await user.selectOptions(screen.getByLabelText('cloudFiles.version'), '2')
  await screen.findByText('.settings')
  await user.click(screen.getByText('cloudFiles.restore'))
  expect(writes).toEqual([])
  await user.click(screen.getByText('cloudFiles.confirm'))
  await waitFor(() =>
    expect(writes).toEqual([['/api/cloud/sandbox-workspaces/w/restore', { revision: 4, from: 2 }]]),
  )
  ui.unmount()
  client.clear()
})

it('never receives saved variable values and submits only staged keys with a confirmed deployment', async () => {
  const user = userEvent.setup()
  const workspace = { workspaceId: 'w', revision: 6, name: 'Project' }
  const active = { generation: 4, entry: 'app.py', domain: 'app.example.test', revision: 5 }
  const item = {
    id: 'machine',
    workspace,
    hosting: null,
    jobs: [],
    appGeneration: 4,
    app: { ...active, envKeys: ['OLD_TOKEN'], history: [], active, ready: true, failed: false },
  }
  const writes: unknown[] = []
  request.mockImplementation(async (path: string, options?: RequestInit) => {
    if (options) {
      writes.push(JSON.parse(String(options.body)))
      return {}
    }
    return path.startsWith('/api/cloud/sandbox-workspaces?')
      ? []
      : {
          canPublish: true,
          canHost: false,
          usage: { bytes: 0, quota: 100 },
          releases: [],
          computers: [item],
        }
  })
  const client = new QueryClient()
  const ui = render(
    <QueryClientProvider client={client}>
      <ComputerControl />
    </QueryClientProvider>,
  )
  try {
    await user.click(await screen.findByText('studioCloud.publish'))
    await user.click(await screen.findByText(/appSetup.variables/))
    await user.click(screen.getByText('access.delete'))
    await user.type(screen.getByPlaceholderText('appSetup.key'), 'API_KEY')
    const password = screen.getByPlaceholderText('appSetup.value')
    expect(password.getAttribute('type')).toBe('password')
    await user.type(password, 'fixture-value')
    await user.click(screen.getByText('appSetup.add'))
    expect(screen.queryByDisplayValue('fixture-value')).toBeNull()
    await user.click(screen.getByText('hosted.publish'))
    expect(writes).toEqual([])
    await user.click(screen.getByText('hosted.confirm'))
    await waitFor(() =>
      expect(writes).toEqual([
        {
          generation: 4,
          revision: 6,
          entry: 'app.py',
          env: { OLD_TOKEN: null, API_KEY: 'fixture-value' },
        },
      ]),
    )
  } finally {
    ui.unmount()
    client.clear()
  }
})

it('opens a template as a Linux project without asking for a hosting release', async () => {
  const user = userEvent.setup()
  let created = false
  const submitted: object[] = []
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  request.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init) {
      submitted.push({ url, body: JSON.parse(String(init.body)) })
      created = true
      return { id: 'created' }
    }
    if (url.startsWith('/api/cloud/sandbox-workspaces?')) return []
    return {
      canLaunch: true,
      canAccess: true,
      canHost: false,
      releases: [],
      usage: { bytes: 0, quota: 100 },
      computers: created
        ? [
            {
              id: 'created',
              workspace: { name: 'Demo', workspaceId: 'workspace', revision: 1 },
              runtime: { desired: 'running', generation: 1, status: 'queued', ready: false },
              hosting: null,
              jobs: [],
            },
          ]
        : [],
    }
  })
  const ui = render(
    <QueryClientProvider client={client}>
      <ComputerControl />
    </QueryClientProvider>,
  )
  try {
    await user.click(await screen.findByText('studioCloud.node'))
    await user.type(screen.getByPlaceholderText('studioCloud.name'), 'Demo')
    await user.click(screen.getByText('studioCloud.boot'))
    await screen.findByText('Demo')
    expect(submitted).toEqual([
      { url: '/api/cloud/computers', body: { name: 'Demo', template: 'node', launch: true } },
    ])
    expect(screen.getByText('control.queued')).toBeTruthy()
    expect(screen.queryByText('control.host')).toBeNull()
  } finally {
    ui.unmount()
    client.clear()
  }
})

it('addresses the project computer and background agent independently', async () => {
  const user = userEvent.setup()
  const client = new QueryClient()
  const calls: object[] = []
  request.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init) {
      calls.push([url, JSON.parse(String(init.body))])
      return {}
    }
    return {
      canHost: true,
      releases: ['test'],
      usage: { bytes: 1, quota: 12 },
      computers: [
        {
          id: 'demo',
          workspace: { workspaceId: 'abc', name: 'One', revision: 1 },
          jobs: [],
          runtime: { generation: 7, status: 'ready', desired: 'running', ready: true },
          hosting: {
            id: 'agent',
            generation: 11,
            desired: 'stopped',
            status: 'stopped',
            placement: 'stopped',
            releaseId: 'test',
          },
        },
      ],
    }
  })
  const ui = render(
    <QueryClientProvider client={client}>
      <ComputerControl />
    </QueryClientProvider>,
  )
  try {
    await user.click(await screen.findByText('studioCloud.restart'))
    await user.click(screen.getByText('studioCloud.agent'))
    expect(screen.queryByText('control.destroy')).toBeNull()
    await user.click(screen.getByText('control.start'))
    await waitFor(() =>
      expect(calls).toEqual([
        ['/api/cloud/computers/demo/actions', { action: 'restart', generation: 7 }],
        ['/api/cloud/computers/demo/agent/actions', { action: 'start', generation: 11 }],
      ]),
    )
  } finally {
    ui.unmount()
    client.clear()
  }
})

it('queues an agent turn without a Linux workstation or manual release selection and cancels it', async () => {
  const user = userEvent.setup()
  const computer = {
    id: 'native',
    workspace: { name: 'Native', workspaceId: 'ws', revision: 8 },
    agentEnabled: false,
    hosting: null,
    jobs: [],
  }
  let turns: object[] = []
  request.mockImplementation(async (url: string, options?: RequestInit) => {
    if (url.endsWith('/turns')) {
      if (options) {
        const input = JSON.parse(String(options.body))
        expect(input).toMatchObject({ revision: 8, text: 'draft' })
        expect(input.clientId).toBeTruthy()
        turns = [
          {
            id: 'receipt',
            origin: 'project',
            input: input.text,
            status: 'queued',
            createdAt: new Date().toISOString(),
            checkpoint: null,
          },
        ]
      }
      return { turns, next: null }
    }
    if (url.endsWith('/receipt/cancel')) {
      turns = []
      return {}
    }
    return {
      canAgent: true,
      canHost: true,
      releases: ['test'],
      computers: [computer],
      usage: { bytes: 5, quota: 100 },
    }
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <ComputerControl />
    </QueryClientProvider>,
  )
  await user.click(await screen.findByText('studioCloud.agent'))
  expect(screen.queryByRole('combobox')).toBeNull()
  await user.type(screen.getByPlaceholderText('projectAgent.prompt'), 'draft')
  await user.click(screen.getByText('projectAgent.send'))
  await screen.findByText('projectAgent.queued')
  await user.click(screen.getByText('projectAgent.cancel'))
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      '/api/cloud/computers/native/turns/receipt/cancel',
      expect.objectContaining({ method: 'POST' }),
    ),
  )
})

it('only delegates a selected group message after an explicit action and opens its project queue', async () => {
  const user = userEvent.setup()
  request.mockImplementation(async (url: string) =>
    url.endsWith('/rooms')
      ? {
          rooms: [
            {
              channelId: 'channel',
              computerId: 'project',
              triggerId: 'trigger',
              projectName: 'Hello',
              active: true,
            },
          ],
        }
      : { turnId: 'new' },
  )
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <DelegateMessage channelId="channel" message={{ id: 'selected', content: 'test' }} />
    </QueryClientProvider>,
  )
  const submit = await screen.findByText('projectTriggers.delegate')
  expect(request).not.toHaveBeenCalledWith(
    '/api/cloud/computers/project/triggers/trigger/messages',
    expect.anything(),
  )
  await user.click(submit)
  await screen.findByText('projectTriggers.delegated')
  expect(screen.getByText('projectTriggers.open').getAttribute('href')).toBe(
    '/app/computers?project=project&tab=agent',
  )
  expect(request).toHaveBeenCalledWith(
    '/api/cloud/computers/project/triggers/trigger/messages',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ messageId: 'selected', text: 'test' }),
    }),
  )
})

function inventoryPage(id: string, next: string | null) {
  return {
    usage: { bytes: 0, quota: 100 },
    releases: [],
    computers: [{ id, workspace: { workspaceId: id, name: id, revision: 1 }, jobs: [] }],
    next,
  }
}

it('loads machines on demand and keeps the selected machine usable after a page failure', async () => {
  const user = userEvent.setup()
  let attempts = 0
  request.mockImplementation(async (url: string) => {
    if (url === '/api/cloud/computers?limit=30') return inventoryPage('first', 'next')
    expect(url).toBe('/api/cloud/computers?limit=30&cursor=next')
    if (++attempts === 1) throw Error('offline')
    return inventoryPage('second', null)
  })
  const client = new QueryClient()
  const ui = render(
    <QueryClientProvider client={client}>
      <ComputerControl />
    </QueryClientProvider>,
  )
  try {
    const more = await screen.findByRole('button', { name: 'common.loadMore' })
    expect(attempts).toBe(0)
    await user.click(more)
    expect((await screen.findByRole('alert')).textContent).toBe('control.error')
    expect(screen.getByRole('heading', { name: 'first' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'common.retry' }))
    await user.click(await screen.findByRole('button', { name: 'second' }))
    expect(screen.getByRole('heading', { name: 'second' })).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(attempts).toBe(2)
  } finally {
    ui.unmount()
    client.clear()
  }
})

it('resolves a later deep link and filters attached workspaces on subsequent import pages', async () => {
  const user = userEvent.setup()
  const calls: string[] = []
  request.mockImplementation(async (url: string) => {
    calls.push(url)
    if (url.startsWith('/api/cloud/computers?'))
      return url.includes('cursor=first')
        ? inventoryPage('second', 'second')
        : url.includes('cursor=second')
          ? inventoryPage('third', null)
          : inventoryPage('first', 'first')
    const attached = { workspaceId: 'third', name: 'linked', revision: 1 }
    const free = { workspaceId: 'unlinked', name: 'available', revision: 2 }
    return url.includes('cursor=more')
      ? { items: [attached, free], next: null }
      : { items: [{ workspaceId: 'first', name: 'bound', revision: 1 }], next: 'more' }
  })
  const client = new QueryClient()
  const ui = render(
    <QueryClientProvider client={client}>
      <ComputerControl project="second" />
    </QueryClientProvider>,
  )
  try {
    await screen.findByRole('heading', { name: 'second' })
    expect(calls).toEqual([
      '/api/cloud/computers?limit=30',
      '/api/cloud/computers?limit=30&cursor=first',
    ])
    await user.click(screen.getByRole('button', { name: 'studioCloud.create' }))
    await user.click(await screen.findByRole('button', { name: 'common.loadMore' }))
    expect(await screen.findByRole('option', { name: 'available · v2' })).toBeTruthy()
    expect(screen.queryByRole('option', { name: /linked/ })).toBeNull()
    expect(calls).toContain('/api/cloud/sandbox-workspaces?limit=30&cursor=more')
    expect(calls).toContain('/api/cloud/computers?limit=30&cursor=second')
  } finally {
    ui.unmount()
    client.clear()
  }
})
