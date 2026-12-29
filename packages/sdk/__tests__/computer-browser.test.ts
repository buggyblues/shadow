/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { connectComputerSurface } from '../src/computer-browser'

const { desktop, terminal, fit, disposeInput } = vi.hoisted(() => {
  const disposeInput = vi.fn()
  return {
    desktop: Object.assign(new EventTarget(), { scaleViewport: false, disconnect: vi.fn() }),
    terminal: {
      cols: 800,
      rows: 400,
      loadAddon: vi.fn(),
      open: vi.fn(),
      write: vi.fn(),
      focus: vi.fn(),
      dispose: vi.fn(),
      onData: vi.fn((_cb: (text: string) => void) => ({ dispose: disposeInput })),
    },
    fit: vi.fn(),
    disposeInput,
  }
})
vi.mock('@novnc/novnc', () => ({
  default: class {
    constructor() {
      return desktop
    }
  },
}))
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    constructor() {
      return terminal
    }
  },
}))
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit = fit
  },
}))

const ticket = { url: 'wss://compute.example/access', protocol: 'shadow.' + 'a'.repeat(64) }
let socket: Socket
class Socket extends EventTarget {
  static OPEN = 1
  static CLOSING = 2
  protocol = 'binary'
  readyState = 0
  binaryType = ''
  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {
    super()
    socket = this
  }
  open() {
    this.readyState = 1
    this.dispatchEvent(new Event('open'))
  }
  close = vi.fn(() => {
    this.readyState = 3
    this.dispatchEvent(new Event('close'))
  })
  send = vi.fn()
}

const onStatus = vi.fn()
const disconnect = vi.fn()
let resize: () => void
let target: HTMLElement
beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  target = document.createElement('div')
  vi.stubGlobal('WebSocket', Socket)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resize = callback
      }
      observe() {}
      disconnect = disconnect
    },
  )
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('sizes a visible terminal, exchanges binary output and JSON input and releases on close', () => {
  const release = connectComputerSurface({ target, mode: 'terminal', ticket, onStatus })
  expect(socket.url).toBe(ticket.url)
  expect(socket.protocols).toEqual(['binary', ticket.protocol])
  expect(socket.binaryType).toBe('arraybuffer')
  expect(target.outerHTML).not.toContain(ticket.protocol)
  socket.open()
  expect(onStatus.mock.calls).toEqual([['connected']])
  expect(terminal.focus).toHaveBeenCalledOnce()
  expect(fit).not.toHaveBeenCalled()
  Object.defineProperties(target.firstElementChild, {
    clientWidth: { value: 300 },
    clientHeight: { value: 150 },
  })
  resize()
  resize()
  expect(socket.send.mock.calls).toEqual([[JSON.stringify({ cols: 500, rows: 300 })]])
  const output = new Uint8Array([0, 255, 2])
  socket.dispatchEvent(new MessageEvent('message', { data: output.buffer }))
  expect(terminal.write).toHaveBeenCalledWith(output)
  const input = terminal.onData.mock.calls[0]![0]
  input('你好\r')
  expect(socket.send).toHaveBeenLastCalledWith(JSON.stringify({ input: '你好\r' }))
  socket.close()
  release()
  resize()
  input('stale')
  expect(socket.send).toHaveBeenCalledTimes(2)
  expect(socket.close).toHaveBeenCalledOnce()
  expect(terminal.dispose).toHaveBeenCalledOnce()
  expect(disposeInput).toHaveBeenCalledOnce()
  expect(disconnect).toHaveBeenCalledOnce()
  expect(onStatus.mock.calls).toEqual([['connected'], ['closed']])
  expect(target.childElementCount).toBe(0)
})

it('waits for the RFB handshake, scales the desktop and detaches old handlers on release', () => {
  const release = connectComputerSurface({ target, mode: 'desktop', ticket, onStatus })
  socket.open()
  expect(desktop.scaleViewport).toBe(true)
  expect(onStatus).not.toHaveBeenCalled()
  desktop.dispatchEvent(new Event('connect'))
  desktop.dispatchEvent(new Event('connect'))
  vi.advanceTimersByTime(31_000)
  const sibling = target.appendChild(document.createElement('span'))
  release()
  release()
  desktop.dispatchEvent(new Event('disconnect'))
  socket.dispatchEvent(new Event('error'))
  expect(onStatus.mock.calls).toEqual([['connected']])
  expect(desktop.disconnect).toHaveBeenCalledOnce()
  expect(socket.close).toHaveBeenCalledOnce()
  expect(target.firstElementChild).toBe(sibling)
})

it('handles peer disconnect without re-entering noVNC disconnect', () => {
  const release = connectComputerSurface({ target, mode: 'desktop', ticket, onStatus })
  desktop.dispatchEvent(new Event('disconnect'))
  release()
  expect(desktop.disconnect).not.toHaveBeenCalled()
  expect(onStatus.mock.calls).toEqual([['closed']])
  expect(target.childElementCount).toBe(0)
})

it('keeps a long paste within the gateway input limit without splitting a Unicode character', () => {
  const release = connectComputerSurface({ target, mode: 'terminal', ticket, onStatus })
  socket.open()
  const prefix = 'a'.repeat(65_535)
  terminal.onData.mock.calls[0]![0](prefix + '🍵')
  expect(socket.send.mock.calls.map(([data]) => JSON.parse(data).input)).toEqual([prefix, '🍵'])
  release()
})

it('closes once if rendering throws while a socket is already open', () => {
  const release = connectComputerSurface({ target, mode: 'terminal', ticket, onStatus })
  socket.open()
  terminal.write.mockImplementationOnce(() => {
    throw Error(ticket.protocol)
  })
  socket.dispatchEvent(new MessageEvent('message', { data: new ArrayBuffer(1) }))
  socket.dispatchEvent(new Event('error'))
  release()
  expect(onStatus.mock.calls).toEqual([['connected'], ['closed']])
  expect(socket.close).toHaveBeenCalledOnce()
  expect(target.childElementCount).toBe(0)
})

it('times out a stalled handshake and ignores late open or error events', () => {
  const release = connectComputerSurface({ target, mode: 'terminal', ticket, onStatus })
  vi.advanceTimersByTime(30_000)
  socket.open()
  socket.dispatchEvent(new Event('error'))
  release()
  expect(onStatus.mock.calls).toEqual([['closed']])
  expect(socket.close).toHaveBeenCalledOnce()
  expect(terminal.focus).not.toHaveBeenCalled()
})

it('cleans up a partial mount even if initialization and disposal both throw', () => {
  terminal.open.mockImplementationOnce(() => {
    throw Error(ticket.protocol)
  })
  terminal.dispose.mockImplementationOnce(() => {
    throw Error(ticket.protocol)
  })
  const release = connectComputerSurface({ target, mode: 'terminal', ticket, onStatus })
  expect(onStatus.mock.calls).toEqual([['closed']])
  expect(socket.close).toHaveBeenCalledOnce()
  expect(target.childElementCount).toBe(0)
  release()
})

it('rejects a gateway echoing the secret protocol', () => {
  const release = connectComputerSurface({ target, mode: 'terminal', ticket, onStatus })
  socket.protocol = ticket.protocol
  socket.open()
  release()
  expect(onStatus.mock.calls).toEqual([['closed']])
  expect(terminal.focus).not.toHaveBeenCalled()
})

it.each([
  { url: 'https://compute.example/access' },
  { url: 'ws://compute.example/access' },
  { url: 'ws://localhost.example/access' },
  { url: 'wss://user:password@compute.example/access' },
  { url: 'wss://compute.example/access?token=' + ticket.protocol },
  { url: 'wss://compute.example/access#fragment' },
  { url: 'wss://compute.example/path/../access' },
  { url: 'wss://compute.example/other' },
  { protocol: 'shadow.invalid' },
  { protocol: ticket.protocol + ',binary' },
])('rejects malformed gateway or ticket before opening a socket (%#)', (override) => {
  const constructor = vi.fn()
  vi.stubGlobal('WebSocket', constructor)
  const release = connectComputerSurface({
    target,
    mode: 'desktop',
    ticket: { ...ticket, ...override },
    onStatus,
  })
  expect(onStatus.mock.calls).toEqual([['closed']])
  expect(constructor).not.toHaveBeenCalled()
  release()
})

it.each(['localhost', '127.0.0.1', '[::1]'])('supports loopback ws on %s', (host) => {
  const url = 'ws://' + host + ':8900/access'
  const release = connectComputerSurface({
    target,
    mode: 'terminal',
    ticket: { ...ticket, url },
    onStatus,
  })
  expect(socket.url).toBe(url)
  release()
  expect(onStatus).not.toHaveBeenCalled()
})
