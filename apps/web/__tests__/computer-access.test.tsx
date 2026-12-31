/** @vitest-environment jsdom */
import type { ShadowManagedComputer } from '@shadowob/sdk'
import type { ComputerSurfaceOptions } from '@shadowob/sdk/computer-browser'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'
import ComputerAccess from '../src/components/computers/computer-access'

const api = vi.fn()
const connect = vi.fn<(options: ComputerSurfaceOptions) => () => void>()
vi.mock('../src/lib/api', () => ({ fetchApi: (...args: unknown[]) => api(...args) }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@shadowob/sdk/computer-browser', () => ({ connectComputerSurface: connect }))

const item = {
  id: 'demo',
  app: null,
  agentEnabled: false,
  appGeneration: 0,
  workspace: { workspaceId: 'ws', name: 'Demo', revision: 1, createdAt: '' },
  jobs: [],
  hosting: null,
  runtime: null,
} satisfies ShadowManagedComputer

beforeEach(() => {
  api.mockReset()
  connect.mockReset()
})

it('keeps the terminal alive across tools, sandboxes preview HTML and issues independent tickets', async () => {
  const modes: string[] = []
  api.mockImplementation(async (path: string, options: RequestInit) => {
    expect(path).toBe('/api/cloud/computers/demo/access')
    const { mode } = JSON.parse(String(options.body))
    modes.push(mode)
    return { url: 'wss://gateway.example/access', protocol: 'shadow.' + mode }
  })
  const closed: string[] = []
  connect.mockImplementation(({ mode, onStatus }) => {
    onStatus('connected')
    return () => {
      closed.push(mode)
    }
  })
  vi.stubGlobal(
    'WebSocket',
    class {
      static OPEN = 1
      readyState = 1
      onopen?: () => void
      onmessage?: (e: { data: string }) => void
      mode: string
      constructor(url: string, protocols: string[]) {
        expect(url).toBe('wss://gateway.example/access')
        expect(protocols[0]).toBe('binary')
        this.mode = protocols[1]!.split('.')[1]!
        queueMicrotask(() => {
          this.onopen?.()
          if (this.mode === 'preview')
            this.onmessage?.({ data: JSON.stringify({ html: '<script>unsafe()</script>' }) })
        })
      }
      close() {
        closed.push(this.mode)
      }
      send() {
        if (this.mode === 'files')
          this.onmessage?.({
            data: JSON.stringify({ items: [{ name: 'demo.md', bytes: 128, folder: false }] }),
          })
      }
    },
  )
  const ui = render(<ComputerAccess item={item} refresh={async () => {}} />)
  try {
    const user = userEvent.setup()
    await screen.findByText('access.connected')
    await user.click(screen.getByText('access.files'))
    await screen.findByText('demo.md')
    await user.click(screen.getByText('access.preview'))
    await user.click(screen.getAllByText('access.preview')[1]!)
    const frame = await screen.findByTitle('access.preview')
    expect(frame.getAttribute('sandbox')).toBe('')
    expect(frame.getAttribute('srcdoc')).toContain("default-src 'none'")
    await user.click(screen.getByText('access.desktop'))
    await waitFor(() =>
      expect(connect).toHaveBeenCalledWith({
        target: expect.any(HTMLElement),
        mode: 'desktop',
        ticket: { url: 'wss://gateway.example/access', protocol: 'shadow.desktop' },
        onStatus: expect.any(Function),
      }),
    )
    expect(modes).toEqual(['terminal', 'files', 'preview', 'desktop'])
    expect(closed).not.toContain('terminal')
  } finally {
    ui.unmount()
    vi.unstubAllGlobals()
  }
  expect(closed).toContain('terminal')
  expect(closed).toContain('desktop')
})

it('retries with a fresh ticket and ignores late replies for an unmounted surface', async () => {
  const user = userEvent.setup()
  const ticket = { url: 'wss://gateway.example/access', protocol: 'shadow.' + 'a'.repeat(64) }
  let resolveTicket!: (ticket: unknown) => void
  const pending = new Promise((resolve) => {
    resolveTicket = resolve
  })
  api
    .mockRejectedValueOnce(Error(ticket.protocol))
    .mockResolvedValueOnce(ticket)
    .mockReturnValueOnce(pending)
  const release = vi.fn()
  connect.mockImplementation(({ onStatus }) => {
    onStatus('connected')
    return release
  })
  const ui = render(<ComputerAccess item={item} refresh={async () => {}} />)
  await user.click(await screen.findByText('access.retry'))
  await screen.findByText('access.connected')
  expect(ui.container.textContent).not.toContain(ticket.protocol)
  await user.click(screen.getByText('access.desktop'))
  await waitFor(() => expect(api).toHaveBeenCalledTimes(3))
  ui.unmount()
  await act(async () => {
    resolveTicket(ticket)
    await pending
  })
  expect(connect).toHaveBeenCalledOnce()
  expect(release).toHaveBeenCalledOnce()
})
