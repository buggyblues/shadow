import { releaseForms } from './releases.js'

// Overview, per-service views, history and health share one project identity.
export function productViews(ui) {
  const {
    $,
    t,
    make,
    btn,
    buttons,
    rpc,
    errorText,
    cell,
    state,
    localTime,
    field,
    edit,
    ask,
    dialog,
    identity,
  } = ui
  const { entryPaths, publish, deploy, create } = releaseForms(ui)
  function snapshots(pc) {
    const computer = pc.name
    const listing = make('div', 'wide', t('loading'))
    const principal = identity()
    const next = (fn) => {
      dialog.addEventListener(
        'close',
        () => {
          if (principal === identity()) fn()
        },
        { once: true },
      )
      dialog.close()
    }
    const add = btn(
      'createSnapshot',
      () =>
        next(() => {
          edit(
            t('createSnapshot') + ' · ' + computer,
            t('pinHelp'),
            [field('snapshot', '', 'text', { wide: true })],
            { op: 'snapshot.create', computer },
            false,
            () => snapshots(pc),
          )
          $('submit').textContent = t('createSnapshot')
        }),
      'primary',
    )
    const { signal, onError } = view(pc, 'snapshots', 'snapshotHelp', [
      listing,
      ...(pc.workspace_state === 'idle' ? [add] : []),
    ])
    rpc({ op: 'snapshot.list', computer }, undefined, signal)
      .then(({ items }) => {
        if (signal.aborted) return
        listing.textContent = items.length ? '' : t('noRows')
        add.disabled = items.length >= 8
        for (const snapshot of items.reverse()) {
          const info = make('div')
          info.append(
            make('strong', '', snapshot.name),
            make(
              'small',
              '',
              t('revision') +
                ' ' +
                snapshot.revision +
                ' · ' +
                t('filesCount') +
                ' ' +
                snapshot.paths.length,
            ),
            make('small', '', localTime(snapshot.created)),
          )
          const item = make('div', 'assetRow')
          const change = (restore) => {
            const action = restore ? 'restoreSnapshot' : 'deleteSnapshot'
            next(() =>
              edit(
                t(action) + ' · ' + computer + ' / ' + snapshot.name,
                t(action + 'Help'),
                [],
                {
                  op: restore ? 'snapshot.restore' : 'snapshot.delete',
                  computer,
                  snapshotId: snapshot.id,
                  snapshot: snapshot.name,
                  confirm: snapshot.name,
                },
                true,
              ),
            )
          }
          item.append(
            info,
            buttons(
              entryPaths(snapshot, 'app').length &&
                btn('publishApp', () => next(() => publish('app', pc, snapshot))),
              entryPaths(snapshot, 'bot').length &&
                btn('publishBot', () => next(() => publish('bot', pc, snapshot))),
              ['sleeping', 'stopped'].includes(pc.state) &&
                btn('restoreSnapshot', () => change(true)),
              btn('deleteSnapshot', () => change(false), 'danger'),
            ),
          )
          listing.append(item)
        }
      })
      .catch(onError)
  }
  // Project owners can deploy without provisioning a computer. Only request
  // the first page here. The per-kind tabs own pagination and service actions.
  async function list() {
    const [bots, apps] = await Promise.all([rpc({ op: 'bot.list' }), rpc({ op: 'app.list' })])
    return { bots: bots.items, apps: apps.items }
  }
  function overview(services, navigate) {
    const content = make('div', 'hosting')
    const routes = make('div', 'hostingRoutes')
    for (const [kind, title, detail] of [
      ['bot', 'hostBot', 'hostBotInfo'],
      ['app', 'hostApp', 'hostAppInfo'],
      ['computer', 'linuxComputer', 'linuxComputerInfo'],
    ]) {
      const section = make('section')
      const action =
        kind === 'computer' ? btn('openComputers', () => navigate('computers')) : create(kind)
      section.append(make('h3', '', t(title)), make('p', '', t(detail)), action)
      routes.append(section)
    }
    const external = make('aside', 'assistantRoute')
    external.append(make('strong', '', t('externalPA')), make('span', '', t('connectPA')))
    content.append(make('p', 'hostingIntro', t('hostingInfo')), routes, external)
    for (const tab of ['bots', 'apps']) {
      // Old, withdrawn services remain accessible in their respective tabs.
      const rows = services[tab]
        .filter((row) => row.state !== 'stopped')
        .sort((a, b) => Date.parse(b.created) - Date.parse(a.created))
      if (!rows.length && services[tab].length < 100) continue
      const heading = make('div', 'line')
      heading.append(make('h3', '', t(tab)))
      if (rows.length > 3 || services[tab].length === 100) {
        heading.append(btn(tab === 'bots' ? 'allBots' : 'allApps', () => navigate(tab)))
      }
      content.append(heading, ...rows.slice(0, 3).map(card))
    }
    return content
  }

  function view(row, action, help, fields) {
    const abort = new AbortController()
    edit(t(action) + ' · ' + row.name, t(help), fields, null)
    dialog.addEventListener('close', () => abort.abort(), { once: true })
    const call = async (q) => {
      abort.signal.throwIfAborted()
      return rpc({ name: row.name, ...q }, undefined, abort.signal)
    }
    const onError = (e) => {
      if (!abort.signal.aborted) $('editError').textContent = errorText(e)
    }
    return { call, onError, signal: abort.signal }
  }
  function logs(row) {
    const log = make('pre', 'wide', t('loading'))
    const { call, onError } = view(row, 'logs', 'logsHelp', [log])
    call({ op: row.kind + '.logs', version: row.version })
      .then((r) => {
        log.textContent = r.logs || r.issue || t('noRows')
      })
      .catch(onError)
  }
  function history(row) {
    const stack = make('div', 'wide', t('loading'))
    const { call, onError } = view(row, 'versions', 'historyHelp', [stack])
    call({ op: row.kind + '.history' })
      .then((r) => {
        stack.replaceChildren()
        for (const item of r.items) {
          const label = make(
            'strong',
            '',
            'v' + item.version + ' · ' + t(item.state === 'active' ? 'serving' : item.state),
          )
          const info = make('div')
          info.append(
            label,
            make('small', '', localTime(item.created)),
            make('small', '', item.sha256.slice(0, 16)),
          )
          if (item.origin) {
            const origin = item.origin
            const details = make('details', 'releaseSource')
            details.append(
              make(
                'summary',
                '',
                t('sourceSnapshot') +
                  ' · ' +
                  origin.computer +
                  ' / ' +
                  origin.snapshot +
                  ' · ' +
                  t('revision') +
                  ' ' +
                  origin.revision,
              ),
              make('small', '', t('entry') + ' · ' + origin.entry),
              make('small', '', origin.snapshotId),
            )
            for (const path of origin.paths) details.append(make('bdi', '', path))
            info.append(details)
          }
          if (item.issue) info.append(make('small', 'error', t(item.issue)))
          const entry = make('div', 'assetRow')
          const next = (action) => {
            dialog.addEventListener('close', action, { once: true })
            dialog.close()
          }
          entry.append(
            info,
            buttons(
              btn('logs', () => next(() => logs(item))),
              item.recoverable &&
                item.switched &&
                item.version !== row.activeVersion &&
                row.state !== 'candidate' &&
                btn('rollback', () =>
                  next(() =>
                    edit(
                      t('rollback') + ' · ' + row.name + ' → v' + item.version,
                      t('rollbackHelp'),
                      [],
                      {
                        op: row.kind + '.rollback',
                        name: row.name,
                        target: item.version,
                        version: row.version,
                        key: crypto.randomUUID(),
                      },
                    ),
                  ),
                ),
            ),
          )
          stack.append(entry)
        }
      })
      .catch(onError)
  }
  function chat(row) {
    const thread = field('session', 'main', 'text', { wide: true })
    const session = thread.querySelector('input')
    const messages = make('div', 'wide messages')
    messages.setAttribute('aria-live', 'polite')
    const msg = field('message', '', 'textarea', { wide: true })
    const text = msg.querySelector('textarea')
    text.rows = 2
    const send = btn('send', async () => submit(false), 'primary')
    const check = btn('checkReceipt', async () => submit(true))
    check.hidden = true
    const actions = buttons(check, send)
    actions.classList.add('wide')
    const { call, onError, signal } = view(row, 'chat', 'chatHelp', [
      thread,
      messages,
      msg,
      actions,
    ])
    let key, output
    async function submit(resume) {
      if (!resume && (!session.reportValidity() || !text.reportValidity() || !text.value.trim()))
        return
      $('editError').textContent = ''
      send.disabled = check.disabled = text.disabled = session.disabled = true
      try {
        if (!resume) {
          key = crypto.randomUUID()
          output = make('div', 'response')
          messages.append(
            make('small', '', session.value + ' · ' + key),
            make('div', 'sent', text.value),
            output,
          )
          const body = { op: 'bot.send', key, session: session.value, text: text.value }
          output.textContent = t('busy')
          messages.scrollTop = messages.scrollHeight
          await call(body)
          text.value = ''
        }
        check.hidden = false
        for (let i = 0; i < 32 && !signal.aborted; i++) {
          const record = await call({ op: 'bot.receipt', key })
          output.textContent = record.reply ?? t(record.issue || record.state)
          messages.scrollTop = messages.scrollHeight
          if (!['queued', 'running'].includes(record.state)) {
            check.hidden = true
            return
          }
          await new Promise((resolve) => setTimeout(resolve, 400))
        }
      } catch (e) {
        if (!resume) output.textContent = errorText(e)
        check.hidden = Boolean(e.code && e.code !== 'unavailable')
        onError(e)
      } finally {
        send.disabled = check.disabled = text.disabled = session.disabled = false
        if (!signal.aborted) text.focus()
      }
    }
    text.onkeydown = (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault()
        submit(false)
      }
    }
    text.focus()
  }
  function preview(row) {
    const path = field('requestPath', '/', 'text', { wide: true })
    const input = path.querySelector('input')
    input.removeAttribute('pattern')
    input.maxLength = 2048
    const meta = make('small', 'wide')
    const response = make('div', 'wide reply')
    const load = btn('fetchPath', read, 'primary')
    const { call, onError } = view(row, 'previewApp', 'previewHelp', [path, load, meta, response])
    async function read() {
      if (!input.reportValidity() || load.disabled) return
      $('editError').textContent = ''
      load.disabled = true
      response.replaceChildren()
      meta.textContent = t('loading')
      try {
        const r = await call({ op: 'app.request', path: input.value })
        meta.textContent = 'HTTP ' + r.status + ' · v' + r.version + ' · ' + r.contentType
        const raw = Uint8Array.from(atob(r.data), (c) => c.charCodeAt(0))
        const text = new TextDecoder().decode(raw)
        const source = make('pre', '', text)
        if (/^text\/html\b/i.test(r.contentType)) {
          // Parse into an inert template, then construct a strictly
          // presentational document. No app markup is attached as-is.
          const parsed = make('template')
          parsed.innerHTML = text
          const allowed = new Set(
            'main section footer article h1 h2 h3 h4 h5 h6 p br hr small strong b em i pre code ul ol li div span blockquote table thead th td tr tbody'.split(
              ' ',
            ),
          )
          const body = make('div', 'site')
          let count = 0
          function render(src, dest, depth) {
            for (const node of src.childNodes) {
              if (++count > 3000 || depth > 24) break
              if (node.nodeType === Node.TEXT_NODE) {
                dest.append(node.textContent)
                continue
              }
              if (!allowed.has(node.localName)) continue
              const child = make(node.localName)
              dest.append(child)
              render(node, child, depth + 1)
            }
          }
          render(parsed.content, body, 0)
          const details = make('details')
          details.append(make('summary', '', t('viewSource')), source)
          response.append(body, details)
        } else response.append(source)
      } catch (e) {
        meta.textContent = ''
        onError(e)
      } finally {
        load.disabled = false
      }
    }
    input.onkeydown = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        read()
      }
    }
    read()
  }
  function card(row) {
    const bot = row.kind === 'bot'
    const el = make('article', 'item product')
    const ready = row.activeReady
    const phase = row.state === 'active' ? (ready ? 'serving' : 'offline') : row.state
    const status = state(phase)
    if (row.issue) status.title = t(row.issue)
    el.append(
      cell(row.name, row.runtime + ' · ' + row.cpu + ' mCPU / ' + row.mem + ' MiB'),
      cell(status, t('latestVersion') + ' · v' + row.version),
      cell(
        row.activeVersion ? 'v' + row.activeVersion : t('noData'),
        row.activeVersion && row.state !== 'active'
          ? t('activeVersion') + ' · ' + t(ready ? 'serving' : 'offline')
          : t('activeVersion'),
      ),
      cell(row.restarts, t('restarts')),
      buttons(
        ready &&
          btn(bot ? 'chat' : 'previewApp', () => (bot ? chat(row) : preview(row)), 'primary'),
        row.state !== 'candidate' && btn('newVersion', () => deploy(row.kind, row)),
        btn('versions', () => history(row)),
        btn('logs', () => logs(row)),
        (row.activeVersion || row.state === 'candidate') &&
          ask(
            'withdraw',
            row.name,
            { op: row.kind + '.stop', name: row.name, version: row.version, confirm: row.name },
            'withdrawHelp',
            true,
          ),
      ),
    )
    return el
  }
  return { list, overview, create, card, snapshots }
}
