/*! noVNC, pako and xterm.js: see computer-browser.LICENSE.txt for licenses and sources. */
import RFB from '@novnc/novnc'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'

export interface ComputerSurfaceOptions {
  target: HTMLElement
  mode: 'desktop' | 'terminal'
  ticket: { url: string; protocol: string }
  onStatus: (status: 'connected' | 'closed') => void
}

// Matches accessRoutes and consumeAccess. A worker can have its own gateway host.
function gateway({ url, protocol }: ComputerSurfaceOptions['ticket']) {
  const endpoint = new URL(url)
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)
  if (
    !(endpoint.protocol === 'wss:' || (loopback && endpoint.protocol === 'ws:')) ||
    url !== endpoint.origin + '/access' ||
    typeof protocol !== 'string' ||
    !/^shadow\.[a-f0-9]{64}$/.test(protocol) ||
    url.includes(protocol.slice(7))
  )
    throw new Error('Invalid computer gateway')

  // Only the handshake receives the single-use secret. Never pass it to the renderer.
  return new WebSocket(url, ['binary', protocol])
}

/** Load this entry and computer-browser.css on demand, then obtain a fresh access ticket. */
export function connectComputerSurface({
  target,
  mode,
  ticket,
  onStatus,
}: ComputerSurfaceOptions): () => void {
  const cleanup: Array<() => void> = []
  let stopped = false
  let connected = false
  const release = () => {
    if (stopped) return
    stopped = true
    for (const dispose of cleanup.reverse()) {
      try {
        dispose()
      } catch {
        // Keep releasing the other resources if a renderer or socket is already gone.
      }
    }
    cleanup.length = 0
  }
  const closed = () => {
    if (stopped) return
    release()
    onStatus('closed')
  }
  const timeout = setTimeout(closed, 30_000)
  cleanup.push(() => clearTimeout(timeout))
  const ready = () => {
    if (stopped || connected) return
    clearTimeout(timeout)
    connected = true
    onStatus('connected')
  }
  const listen = (source: EventTarget, name: string, handler: EventListener) => {
    const handle = (event: Event) => {
      if (stopped) return
      try {
        handler(event)
      } catch {
        closed()
      }
    }
    source.addEventListener(name, handle)
    cleanup.push(() => source.removeEventListener(name, handle))
  }

  try {
    if (mode !== 'desktop' && mode !== 'terminal') throw new Error('Invalid computer surface')
    const socket = gateway(ticket)
    cleanup.push(() => {
      if (socket.readyState < WebSocket.CLOSING) socket.close()
    })
    socket.binaryType = 'arraybuffer'
    listen(socket, 'error', closed)
    listen(socket, 'open', (event) => {
      if (socket.protocol !== 'binary') {
        event.stopImmediatePropagation()
        closed()
      }
    })

    // Only remove our own mount. A retry can reuse the host before an old socket closes.
    const mount = target.ownerDocument.createElement('div')
    mount.style.cssText = 'width:100%;height:100%;overflow:hidden'
    target.appendChild(mount)
    cleanup.push(() => mount.remove())
    if (mode === 'desktop') {
      const rfb = new RFB(mount, socket, { shared: true })
      let disconnected = false
      cleanup.push(() => {
        if (!disconnected) rfb.disconnect()
      })
      rfb.scaleViewport = true
      listen(rfb, 'connect', ready)
      listen(rfb, 'disconnect', () => {
        disconnected = true
        closed()
      })
      listen(rfb, 'securityfailure', closed)
      listen(rfb, 'credentialsrequired', closed)
    } else {
      const term = new Terminal({ cursorBlink: true, fontSize: 14, scrollback: 3000 })
      cleanup.push(() => term.dispose())
      const fit = new FitAddon()
      term.loadAddon(fit)
      term.open(mount)
      const send = (message: string) => {
        if (stopped || socket.readyState !== WebSocket.OPEN) return
        try {
          socket.send(message)
        } catch {
          closed()
        }
      }
      let lastSize = ''
      const resize = () => {
        if (stopped || mount.clientWidth < 50 || mount.clientHeight < 40) return
        try {
          fit.fit()
          const size = JSON.stringify({
            cols: Math.max(1, Math.min(term.cols, 500)),
            rows: Math.max(1, Math.min(term.rows, 300)),
          })
          if (socket.readyState === WebSocket.OPEN && lastSize !== size) {
            lastSize = size
            send(size)
          }
        } catch {
          closed()
        }
      }
      const observer = new ResizeObserver(resize)
      cleanup.push(() => observer.disconnect())
      observer.observe(mount)
      listen(socket, 'open', () => {
        resize()
        if (stopped) return
        term.focus()
        ready()
      })
      listen(socket, 'close', closed)
      listen(socket, 'message', (event) => {
        const { data } = event as MessageEvent
        if (!(data instanceof ArrayBuffer)) return closed()
        term.write(new Uint8Array(data))
      })
      const subscription = term.onData((input) => {
        // The gateway bounds each input frame. Keep surrogate pairs together on long pastes.
        for (let start = 0; start < input.length && !stopped; ) {
          let end = Math.min(start + 65_536, input.length)
          const last = input.charCodeAt(end - 1)
          if (end < input.length && last >= 0xd800 && last <= 0xdbff) end--
          send(JSON.stringify({ input: input.slice(start, end) }))
          start = end
        }
      })
      cleanup.push(() => subscription.dispose())
    }
  } catch {
    // Browser/renderer exceptions can include handshake details. Expose only the state.
    closed()
  }
  return release
}
