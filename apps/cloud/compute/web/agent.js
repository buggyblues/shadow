// The same context ID can arrive from the SDK, CLI or project console.
// No local file access is implied by joining a conversation.
export function sessionTools({
  $,
  t,
  make,
  btn,
  field,
  edit,
  dialog,
  rpc,
  identity,
  errorText,
  state,
}) {
  async function list(op, owner) {
    const items = []
    let after = 0
    do {
      const result = await rpc({ op, after })
      if (identity() !== owner) return []
      items.push(...result.items)
      if (result.items.length < 100) break
      after = result.items.at(-1).id
    } while (items.length < 256)
    return items
  }
  function form(machines, bindings) {
    const context = field('context', 'session-' + crypto.randomUUID().slice(0, 8), 'text')
    const name = context.querySelector('input')
    const pin = field('computer', '', 'text', { label: 'where' })
    const target = make('select')
    target.name = 'computer'
    pin.querySelector('input').replaceWith(target)
    target.append(new Option(t('autoSelect'), ''))
    const allowed = identity().tools
    const tools = new Set()
    const active = (m) => m.state === 'ready' && m.online && !m.owner_mode
    for (const pc of machines) {
      const option = new Option(
        pc.name +
          (active(pc)
            ? ''
            : ' · ' + t(pc.owner_mode ? 'held' : pc.state === 'ready' ? 'offline' : pc.state)),
        pc.name,
      )
      option.disabled = !active(pc)
      target.append(option)
      for (const tool of pc.tools) if (!allowed || allowed.includes(tool)) tools.add(tool)
    }
    const tool = field('tool', 'system.info', Array.from(tools))
    const select = tool.querySelector('select')
    if (select.selectedIndex < 0 && tools.size) select.selectedIndex = 0
    const key = field('key', crypto.randomUUID())
    const input = field('input', '{}', 'textarea', { wide: true })
    const editor = input.querySelector('textarea')
    editor.spellcheck = false
    editor.rows = 2
    const preview = make('div', 'wide selectedComputer')
    preview.setAttribute('role', 'status')
    const existing = make('section', 'wide knownBindings')
    if (bindings.length) existing.append(make('h3', '', t('knownBindings')))
    let timer, request, valid
    function descriptor() {
      let input
      try {
        input = JSON.parse(editor.value)
      } catch {
        return null
      }
      if (!input || Array.isArray(input) || typeof input !== 'object') return null
      return {
        context: name.value,
        tool: select.value,
        input,
        ...(target.value ? { computer: target.value } : {}),
      }
    }
    function review() {
      clearTimeout(timer)
      request?.abort()
      const body = descriptor()
      const attached = bindings.find((link) => link.context === name.value)
      $('submit').disabled = true
      valid = null
      preview.classList.remove('blocked')
      const invalid = (reason) => {
        preview.replaceChildren(make('span', '', reason))
        preview.classList.add('blocked')
      }
      if (!body) return invalid(t('badJson'))
      if (!name.validity.valid) return invalid(t('invalid_context'))
      if (!tools.size) return invalid(t('no_eligible_computer'))
      if (attached && target.value && attached.computer !== target.value)
        return invalid(t('binding_conflict'))
      preview.textContent = t('selecting')
      request = new AbortController()
      const signal = request.signal
      timer = setTimeout(async () => {
        try {
          const result = await rpc({ ...body, op: 'computer.select' }, undefined, signal)
          if (signal.aborted || !preview.isConnected) return
          preview.replaceChildren(
            make('strong', '', result.computer + '  ·  ' + t('reason' + result.reason)),
            make('span', '', t(result.binding ? 'boundHelp' : 'routingHelp')),
          )
          $('submit').disabled = false
          valid = JSON.stringify(body)
        } catch (error) {
          if (!signal.aborted && preview.isConnected) invalid(errorText(error))
        }
      }, 170)
    }
    function detach(binding) {
      const owner = identity()
      dialog.addEventListener(
        'close',
        () => {
          if (identity() === owner)
            edit(
              t('unbind') + ' · ' + binding.context,
              t('unbindHelp') + ' ' + binding.computer,
              [],
              { op: 'computer.unbind', context: binding.context, id: binding.id },
            )
        },
        { once: true },
      )
      dialog.close()
    }
    for (const entry of bindings) {
      const row = make('div', 'bindingRow')
      const pick = btn('useContext', () => {
        name.value = entry.context
        target.value = ''
        review()
        name.focus()
      })
      pick.textContent = entry.context + '  →  ' + entry.computer
      row.append(
        pick,
        state(entry.owner_mode ? 'held' : entry.state),
        btn('unbind', () => detach(entry)),
      )
      existing.append(row)
    }
    name.oninput = target.onchange = select.onchange = editor.oninput = review
    edit(
      t('sessionTask'),
      t('sessionHelp'),
      [context, pin, tool, key, input, preview, existing],
      (values) => {
        const body = descriptor()
        if (!body || valid !== JSON.stringify(body))
          throw Object.assign(new Error(), { code: 'invalid_context' })
        return { ...body, op: 'task.dispatch', key: values.key }
      },
      false,
      'tasks',
    )
    $('submit').textContent = t('dispatch')
    dialog.addEventListener(
      'close',
      () => {
        clearTimeout(timer)
        request?.abort()
        $('submit').disabled = false
      },
      { once: true },
    )
    review()
    name.focus()
  }
  return () =>
    btn('sessionTask', async () => {
      const owner = identity()
      const loading = make('div', 'wide', t('selecting'))
      edit(t('sessionTask'), t('sessionHelp'), [loading], null)
      try {
        const [machines, bindings] = await Promise.all([
          list('computer.list', owner),
          list('computer.bindings', owner),
        ])
        if (owner === identity() && loading.isConnected && dialog.open) form(machines, bindings)
      } catch (err) {
        if (owner === identity() && loading.isConnected && dialog.open)
          loading.textContent = errorText(err)
      }
    })
}
