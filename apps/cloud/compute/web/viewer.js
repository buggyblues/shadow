// Share the project grant only with the RPC client. Each connection uses a
// fresh ticket. Disconnecting detaches the viewer, leaving control with the user.
export function viewer({ $, make, btn, rpc, errorText, t, note, refresh, identity }) {
  const modal = $('remote'),
    viewport = $('display'),
    line = $('remoteStatus')
  let closeLink = () => {},
    version = 0,
    style
  const active = () => modal.open
  const status = (text, cls = '') => {
    line.textContent = text
    line.className = cls
  }
  function terminate() {
    version++
    closeLink()
    closeLink = () => {}
    viewport.replaceChildren()
  }
  function disconnect() {
    terminate()
    if (active()) modal.close()
  }
  modal.addEventListener('close', () => {
    terminate()
    $('remoteActions').replaceChildren()
    $('remoteTitle').replaceChildren()
    status('')
    // The details view can take control before the list has seen that state.
    // On close, focus returns to a list row and pauses background polling.
    if (identity() && !document.hidden) refresh()
  })
  window.addEventListener('pagehide', disconnect)
  function terminalStyle() {
    if (!style) {
      style = new Promise((resolve, reject) => {
        const link = make('link')
        link.rel = 'stylesheet'
        link.href = '/viewer/v1/@xterm/xterm/css/xterm.css'
        link.onload = resolve
        link.onerror = () => {
          style = undefined
          link.remove()
          reject(new Error())
        }
        document.head.append(link)
      })
    }
    return style
  }
  async function save(row) {
    const local = active()
    const id = version
    const report = (s, error = false) => {
      if (id !== version) return
      if (local) status(s, error ? 'error' : 'ok')
      else note(s, error)
    }
    try {
      report(t('saving'))
      const q = { computer: row.name }
      const receipt = await rpc({ op: 'session.save', ...q })
      for (let i = 0; i < 24 && id === version; i++) {
        await new Promise((resolve) => setTimeout(resolve, 260))
        if (id !== version) return
        const state = await rpc({ op: 'computer.get', ...q })
        if (state.workspace_seq !== receipt.workspace_seq)
          throw Object.assign(new Error(), { code: 'stale_target' })
        if (state.issue) throw Object.assign(new Error(), { code: state.issue })
        if (state.workspace_state === 'live') {
          report(t('saved') + ' · ' + t('revision') + ' ' + state.revision)
          if (!local) refresh()
          return
        }
      }
      report(t('checkSave'), true)
    } catch (e) {
      report(errorText(e), true)
    }
  }
  async function show(row, mode) {
    terminate()
    const id = version
    const current = () => id === version && active()
    const desktop = mode === 'desktop'
    const retry = btn('reconnect', () => show(row, mode), 'primary')
    retry.hidden = true
    const checkpoint = btn('saveWork', async () => {
      checkpoint.disabled = true
      await save(row)
      if (current()) checkpoint.disabled = false
    })
    checkpoint.disabled = true
    $('remoteActions').replaceChildren(retry, checkpoint, btn('detach', disconnect))
    $('remoteKind').textContent = t(mode) + ' · ' + row.runtime
    $('remoteTitle').textContent = row.name
    viewport.className = mode
    status(t('connecting'))
    if (!active()) modal.showModal()
    function ready() {
      if (!current()) return
      checkpoint.disabled = false
      status(t('connected'), 'ok')
    }
    function failure(text) {
      if (!current()) return
      checkpoint.disabled = true
      retry.hidden = false
      status(text, 'error')
    }
    try {
      // Load the viewer first. It can take longer than the ticket lifetime
      // over a slow tunnel, especially on the first desktop connection.
      const lib = desktop
        ? await import('/viewer/v1/@novnc/novnc/core/client.js')
        : (await Promise.all([import('/viewer/v1/@xterm/xterm/lib/xterm.mjs'), terminalStyle()]))[0]
      if (!current()) return
      const small = matchMedia('(max-width: 720px)').matches
      const geometry = desktop
        ? {}
        : {
            columns: Math.max(
              24,
              Math.min(120, Math.floor((viewport.clientWidth - 52) / (small ? 8 : 10))),
            ),
            rows: Math.max(
              10,
              Math.min(32, Math.floor((window.innerHeight * 0.64 - 32) / (small ? 15 : 18))),
            ),
          }
      const grant = await rpc({ op: 'session.open', computer: row.name, mode, ...geometry })
      if (!current()) return
      if (
        grant.path !== '/api/compute/v1/session' ||
        grant.protocol !== 'ninoid.session.v1' ||
        !/^[a-f0-9]{64}$/.test(grant.ticket)
      )
        throw new Error()
      const url = 'wss://' + location.host + grant.path
      const protocols = [grant.protocol, 'ticket.' + grant.ticket]
      if (desktop) {
        const client = new lib.default(viewport, url, { shared: false, wsProtocols: protocols })
        closeLink = () => client.disconnect()
        client.scaleViewport = true
        client.resizeSession = false
        client.viewOnly = false
        const move = btn('panView', () => {
          client.dragViewport = !client.dragViewport
          move.textContent = t(client.dragViewport ? 'controlView' : 'panView')
          client.focus()
        })
        move.hidden = true
        const zoom = btn('zoomView', () => {
          const zooming = client.scaleViewport
          client.scaleViewport = !zooming
          client.clipViewport = zooming
          client.dragViewport = zooming
          zoom.textContent = t(zooming ? 'fitView' : 'zoomView')
          move.textContent = t('controlView')
          move.hidden = !zooming
          client.focus()
        })
        $('remoteActions').prepend(zoom, move)
        client.addEventListener('connect', () => {
          ready()
          if (current()) client.focus()
        })
        client.addEventListener('disconnect', () => failure(t('detached')))
        client.addEventListener('credentialsrequired', () => client.disconnect())
      } else {
        const term = new lib.Terminal({
          cols: geometry.columns,
          rows: geometry.rows,
          fontSize: small ? 12 : 15,
          cursorBlink: true,
          scrollback: 3000,
          allowProposedApi: false,
          theme: { background: '#0c0d11', foreground: '#ececf7', cursor: '#a99dff' },
        })
        const element = make('div', 'tty')
        viewport.append(element)
        term.open(element)
        const socket = new WebSocket(url, protocols)
        closeLink = () => {
          socket.close()
          term.dispose()
        }
        socket.binaryType = 'arraybuffer'
        let first = true
        socket.onmessage = (event) => {
          if (!current()) return
          if (first) {
            first = false
            ready()
            term.focus()
          }
          term.write(new Uint8Array(event.data))
        }
        socket.onclose = () => failure(t('detached'))
        socket.onerror = () => failure(t('detached'))
        term.onData((text) => {
          if (!current() || socket.readyState !== WebSocket.OPEN) return
          const data = new TextEncoder().encode(text)
          if (socket.bufferedAmount + data.byteLength > 262144) {
            status(t('inputLimit'), 'error')
            return
          }
          for (let i = 0; i < data.byteLength; i += 16384) socket.send(data.subarray(i, i + 16384))
        })
      }
    } catch (e) {
      failure(e.code ? errorText(e) : t('viewerUnavailable'))
    }
  }
  return { show, active, disconnect, save }
}
