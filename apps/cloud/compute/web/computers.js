// Only the controller can offer an environment. Artwork and copy are local,
// independent of capability discovery and never used to construct a request.
const scenes = new Map([
  ['game', ['gameScene', 'gameInfo', 'HTTP']],
  ['render', ['renderScene', 'renderInfo', 'Blender']],
  ['development', ['developmentScene', 'developmentInfo', 'Git · Python']],
  ['terminal', ['terminalScene', 'terminalInfo', 'Python']],
  ['desktop', ['desktopScene', 'desktopInfo', 'Openbox']],
  ['media', ['mediaScene', 'mediaInfo', 'FFmpeg']],
  ['site', ['siteScene', 'siteInfo', 'HTML']],
  ['bot', ['botScene', 'botInfo', 'Python']],
  ['workspace', ['workspaceScene', 'workspaceInfo', 'TXT']],
  ['custom', ['customScene', 'customInfo']],
])
// These routes describe external device requirements. They never synthesize
// a compute preset or request a machine on the user's behalf.
const external = {
  mac: ['macScene', 'macInfo', 'Xcode', 'macOS', 'macRequirements'],
  windows: ['winScene', 'winInfo', 'Desktop', 'Windows', 'winRequirements'],
}
const starters = {
  development: ['runDevelopment', 'cd "$HOME" && python3 -m venv --without-pip .venv'],
  terminal: ['runReport', 'python3 report.py'],
  render: ['runScene', 'blender -b -t 1 --factory-startup --python-exit-code 1 -P scene.py'],
  game: ['runGame', 'python3 room.py --check'],
  site: ['runSite', 'python3 -m http.server 8080 --bind 127.0.0.1'],
  bot: ['runBot', 'python3 -m py_compile notes.py'],
}
const namespace = 'http://www.w3.org/2000/svg'
function illustration(scene, make) {
  const frame = make('span', 'computerFrame')
  const screen = document.createElementNS(namespace, 'svg')
  screen.setAttribute('viewBox', '0 0 240 132')
  screen.setAttribute('aria-hidden', 'true')
  const use = document.createElementNS(namespace, 'use')
  use.setAttribute('href', '/scenes.svg#' + scene)
  screen.append(use)
  frame.append(screen)
  const well = make('span', 'computerArt')
  well.append(frame)
  return well
}

export function computerViews({
  $,
  t,
  make,
  btn,
  buttons,
  field,
  edit,
  identity,
  dialog,
  localTime,
  state,
  cell,
  rpc,
  errorText,
}) {
  function title(preset) {
    return t((scenes.get(preset) || scenes.get('custom'))[0])
  }
  function amount(offer, micros) {
    if (micros == null || !offer.rates) return t('noRate')
    const price = (micros / 1000000).toLocaleString(document.documentElement.lang, {
      minimumFractionDigits: 2,
      maximumFractionDigits: micros && micros < 10000 ? 6 : 2,
    })
    return offer.rates.currency + ' ' + price + t('perMonth')
  }
  function optionGroup(key) {
    const section = make('section', 'wide configGroup')
    const group = make('div', 'configOptions')
    group.setAttribute('role', 'group')
    group.setAttribute('aria-label', t(key))
    section.append(make('h3', '', t(key)), group)
    return [section, group]
  }
  function operatingSystems() {
    const [box, group] = optionGroup('operatingSystem')
    group.classList.add('osOptions')
    for (const [system, icon, available] of [
      ['Linux', 'unix', true],
      ['Windows', 'windows', false],
      ['macOS', 'mac', false],
    ]) {
      const card = make('button', 'configCard osOption')
      card.type = 'button'
      card.setAttribute('aria-pressed', String(available))
      card.disabled = !available
      const mark = make('span', 'osMark ' + icon, available ? '>_' : '')
      mark.setAttribute('aria-hidden', 'true')
      const info = make('span', 'cardLines')
      info.append(
        make('strong', '', system),
        make('span', 'subline', t(available ? 'linuxImage' : 'notOffered')),
      )
      card.append(mark, info)
      group.append(card)
    }
    return box
  }
  function requirements(preset, descriptor) {
    const [key, desc, program, system, guide] = descriptor
    const box = make('div', 'wide sceneRequirements')
    box.append(
      illustration(preset, make),
      make('strong', '', system + ' · ' + program),
      make('p', '', t(guide)),
      make('p', 'subline', t('scopeNote')),
    )
    edit(t(key), t(desc), [box], null)
  }
  function starter(preset) {
    const steps = starters[preset]
    if (!steps) return null
    const guide = make('details', 'wide sceneGuide')
    guide.append(
      make('summary', '', t('firstSteps')),
      make('p', '', t(steps[0])),
      make('pre', '', steps[1]),
    )
    return guide
  }
  function configure(item, options) {
    const { offer } = options
    const local = item.preset === 'development'
    const storageLabel = local ? 'localHome' : 'projectOnly'
    const runtimes = item.choices.map((choice) => choice.runtime)
    const runtime = field('runtime', runtimes[0], runtimes)
    const name = field('computer', '', 'text', { label: 'computerName' })
    name.querySelector('input').placeholder = item.preset + '-01'
    const limit = identity()
    const cpuMax = Math.min(4000, limit.maxCpu)
    const memMax = Math.min(4096, limit.maxMem)
    const cpu = field('cpu', Math.min(cpuMax, item.cpu), 'number', { min: 100, max: cpuMax })
    const mem = field('mem', Math.min(memMax, item.mem), 'number', { min: 64, max: memMax })
    const region = field('region', offer.region, [offer.region])
    const disk = field('storageMiB', 0, [])
    const storage = disk.querySelector('select')
    const current = runtime.querySelector('select')
    const cores = cpu.querySelector('input')
    const ram = mem.querySelector('input')
    const [plans, group] = optionGroup('plan')
    const controls = make('div', 'wide configuration')
    controls.append(region, disk, cpu, mem)
    const summary = make('section', 'wide setupSummary')
    const price = make('strong', 'monthly')
    const check = make('span', 'quoteStatus')
    check.setAttribute('role', 'status')
    const explanation = make('span', 'setupNote')
    const line = make('div', 'setupLine')
    const amountTitle = make('span', '', t('fullMonth'))
    line.append(amountTitle, price)
    summary.append(check, explanation)
    const selected = () => item.choices.find((o) => o.runtime === current.value)
    const values = () => ({
      os: options.os,
      preset: item.preset,
      runtime: current.value,
      cpu: cores.valueAsNumber,
      mem: ram.valueAsNumber,
      region: offer.region,
      storageMiB: Number(storage.value),
      offerVersion: offer.version,
    })
    let previous = null
    let timer
    let pending
    function recalc() {
      clearTimeout(timer)
      pending?.abort()
      const spec = values()
      const choice = selected()
      const active = choice.plans.find(
        (p) => p.cpu === spec.cpu && p.mem === spec.mem && p.storageMiB === spec.storageMiB,
      )
      for (const card of group.children)
        card.setAttribute('aria-pressed', String(card.dataset.tier === active?.tier))
      explanation.textContent = [
        local ? t('localHomeHint') : spec.storageMiB ? t('homeHint') : t('projectOnlyHint'),
        t('includedFiles') + ' · ' + (item.initialFiles.join(', ') || t('emptyDisk')),
        t(choice.runtime === 'runc' ? 'privateRuntime' : 'sharedRuntime'),
      ].join('  ')
      check.className = 'quoteStatus'
      previous = null
      $('submit').disabled = true
      if (!cores.validity.valid || !ram.validity.valid || spec.mem < spec.storageMiB * 4) {
        check.textContent = t(
          spec.mem < spec.storageMiB * 4 ? 'homeMemory' : 'invalid_configuration',
        )
        check.classList.add('warning')
        price.textContent = '—'
        return
      }
      const show = (snapshot) => {
        if (!dialog.open || !summary.isConnected) return
        const block = snapshot.paused
          ? 'schedulingStopped'
          : !snapshot.remaining
            ? 'computerLimit'
            : !snapshot.supported
              ? 'no_eligible_node'
              : ''
        price.textContent = block ? '—' : amount(offer, snapshot.monthlyMicros)
        check.textContent = t(block || (snapshot.free ? 'availableHint' : 'queueHint'))
        check.classList.toggle('warning', Boolean(block || !snapshot.free))
        if (!block) previous = JSON.stringify(spec)
        $('submit').disabled = Boolean(block)
      }
      if (active) {
        show({ ...active, paused: options.paused, remaining: options.remaining, supported: true })
        return
      }
      check.textContent = t('quoting')
      price.textContent = '…'
      const task = new AbortController()
      pending = task
      timer = setTimeout(async () => {
        try {
          const result = await rpc({ ...spec, op: 'computer.quote' }, undefined, task.signal)
          if (!task.signal.aborted) show(result)
        } catch (err) {
          if (task.signal.aborted || !summary.isConnected) return
          price.textContent = '—'
          check.classList.add('warning')
          check.textContent = errorText(err)
        }
      }, 180)
    }
    function applyPlan(p) {
      cores.value = p.cpu
      ram.value = p.mem
      storage.value = String(p.storageMiB)
      recalc()
    }
    function updateChoices() {
      const choice = selected()
      storage.replaceChildren(
        ...options.storageMiB
          .filter((n) => n === 0 || choice.drive)
          .map((n) => new Option(n ? n + ' MiB' : t(storageLabel), String(n))),
      )
      group.replaceChildren()
      plans.hidden = choice.plans.length === 0
      for (const p of choice.plans) {
        const card = btn(p.tier, () => applyPlan(p), 'configCard planOption')
        card.dataset.tier = p.tier
        const limits = make('span', 'subline', p.cpu / 1000 + ' vCPU  ·  ' + p.mem + ' MiB')
        card.replaceChildren(
          make('strong', '', t(p.tier)),
          make('span', 'planPrice', amount(offer, p.monthlyMicros)),
          limits,
          make(
            'span',
            'subline',
            p.storageMiB ? p.storageMiB + ' MiB ' + t('homeStorage') : t(storageLabel),
          ),
        )
        group.append(card)
      }
      if (choice.plans.length) applyPlan(choice.plans[0])
      else recalc()
    }
    current.onchange = updateChoices
    cores.oninput = ram.oninput = storage.onchange = recalc
    edit(
      title(item.preset),
      t(scenes.get(item.preset)[1]),
      [operatingSystems(), plans, controls, name, runtime, starter(item.preset), summary].filter(
        Boolean,
      ),
      (form) => {
        const spec = values()
        if (previous !== JSON.stringify(spec))
          throw Object.assign(new Error(), { code: 'invalid_configuration' })
        return { ...spec, op: 'computer.create', computer: form.computer }
      },
      false,
      'computers',
    )
    $('editError').before(line)
    dialog.addEventListener(
      'close',
      () => {
        clearTimeout(timer)
        pending?.abort()
        line.remove()
        $('submit').disabled = false
      },
      { once: true },
    )
    $('submit').textContent = t('startComputer')
    updateChoices()
    dialog.scrollTop = 0
  }
  function picker(head, options, back, showBudget) {
    const items = (options?.items || []).filter(
      (item) => scenes.has(item.preset) && item.choices.length,
    )
    const blocked = !options
      ? 'catalogError'
      : options.paused
        ? 'schedulingStopped'
        : !options.remaining
          ? 'computerLimit'
          : !items.length
            ? 'no_eligible_node'
            : ''
    const custom = items.find((item) => item.preset === 'custom')
    const controls = buttons(back && btn('returnList', back), btn('spend', showBudget))
    if (custom) {
      const button = btn('customScene', () => configure(custom, options), 'customSetup')
      button.setAttribute('aria-label', t('customScene'))
      button.disabled = Boolean(blocked)
      controls.append(button)
    }
    head.replaceChildren(make('h2', '', t('chooseScene')), controls)
    const body = make('div', 'catalog')
    if (blocked) body.append(make('div', 'empty', t(blocked)))
    const grid = make('div', 'sceneGrid')
    const index = new Map(items.map((item) => [item.preset, item]))
    const primary = [
      'terminal',
      index.has('development') ? 'development' : 'desktop',
      'site',
      'bot',
      'game',
      'render',
    ]
    for (const id of primary) {
      const item = index.get(id)
      const descriptor = external[id] || scenes.get(id)
      const [key, desc, program, system = 'Linux'] = descriptor
      const card = btn(
        key,
        () => {
          if (item) configure(item, options)
          else
            requirements(
              id,
              external[id] || [
                key,
                desc,
                program,
                system,
                id === 'render' ? 'renderRequirements' : 'no_eligible_node',
              ],
            )
        },
        'scene',
      )
      card.disabled = Boolean(item && blocked)
      card.dataset.preset = id
      card.setAttribute('aria-label', t(key))
      card.setAttribute('aria-description', item ? t(desc) : t('viewRequirements'))
      const details = make('span', 'sceneBody')
      const tags = make('span', 'sceneLabels')
      tags.append(make('span', '', system), make('span', '', program))
      if (item) {
        const size = item.cpu / 1000 + ' vCPU · ' + item.mem + ' MiB'
        tags.append(make('span', 'sceneSize', size))
        if (!blocked && !item.choices.some((choice) => choice.free))
          tags.append(make('span', 'queueLabel', t('mayQueue')))
      } else tags.append(make('span', 'sceneSize', t('viewRequirements')))
      details.append(make('strong', '', t(key)), make('span', 'sceneHelp', t(desc)), tags)
      card.replaceChildren(illustration(id, make), details)
      grid.append(card)
    }
    body.append(grid)
    const alternatives = items.filter(
      (item) => item.preset !== 'custom' && !primary.includes(item.preset),
    )
    if (alternatives.length || Object.keys(external).length) {
      const extra = make('div', 'moreScenes')
      extra.append(make('span', '', t('moreScenes')))
      for (const item of alternatives) {
        const [key] = scenes.get(item.preset)
        const button = btn(key, () => configure(item, options))
        button.disabled = Boolean(blocked)
        button.dataset.preset = item.preset
        extra.append(button)
      }
      for (const [id, descriptor] of Object.entries(external)) {
        const button = btn(descriptor[0], () => requirements(id, descriptor))
        button.dataset.preset = id
        button.title = t('viewRequirements')
        extra.append(button)
      }
      body.append(extra)
    }
    return body
  }
  function estimated(offer, cpu, mem, storage) {
    const rates = offer.rates
    if (!rates) return t('noRate')
    return amount(
      offer,
      Math.round(
        (cpu * rates.vcpu * 1024 + (mem * rates.memoryGib + storage * rates.storageGib) * 1000) /
          1024000,
      ),
    )
  }
  function interval(seconds) {
    return seconds ? seconds + ' ' + t('secondsUnit') : t('manualOnly')
  }
  function autosave(row) {
    const control = field('everySeconds', row.autosave_seconds, [0, 30, 60, 300, 900], {
      wide: true,
    })
    for (const option of control.querySelector('select').options)
      option.textContent = interval(Number(option.value))
    edit(t('autosave') + ' · ' + row.name, t('autosaveHelp'), [control], (v) => ({
      op: 'computer.autosave',
      computer: row.name,
      version: row.config_version,
      everySeconds: Number(v.everySeconds),
    }))
    $('submit').textContent = t('change')
  }
  function resize(row) {
    const account = identity()
    const cpu = field('cpu', row.cpu, 'number', { min: 100, max: Math.min(4000, account.maxCpu) })
    const mem = field('mem', row.mem, 'number', { min: 64, max: Math.min(4096, account.maxMem) })
    const home = field(
      'storageMiB',
      row.storage_mib,
      row.home === 'local' ? [0] : [0, 8, 16, 32, 64].filter((size) => size >= row.storage_mib),
    )
    const select = home.querySelector('select')
    for (const el of select.options)
      el.textContent = Number(el.value)
        ? el.value + ' MiB'
        : t(row.home === 'local' ? 'localHome' : 'projectOnly')
    const total = make('section', 'wide setupLine')
    const cost = make('strong', 'monthly')
    total.append(make('span', '', t('fullMonth')), cost)
    function estimate() {
      const a = cpu.querySelector('input'),
        b = mem.querySelector('input')
      cost.textContent =
        !a.validity.valid || !b.validity.valid
          ? '—'
          : estimated(row.offer, a.valueAsNumber, b.valueAsNumber, +select.value)
      b.setCustomValidity(+select.value * 4 > b.valueAsNumber ? t('homeMemory') : '')
    }
    select.onchange = cpu.oninput = mem.oninput = estimate
    estimate()
    edit(
      t('resize') + ' · ' + row.name,
      t(row.home === 'local' ? 'localHomeHint' : 'resizeHelp'),
      [cpu, mem, home, total],
      (v) => ({
        op: 'computer.resize',
        computer: row.name,
        cpu: v.cpu,
        mem: v.mem,
        storageMiB: Number(v.storageMiB),
        version: row.config_version,
        offerVersion: row.offer.version,
      }),
    )
    $('submit').textContent = t('change')
  }
  function details(initial, viewer) {
    const owner = identity()
    const controller = new AbortController()
    const titleLine = make('div', 'detailHeading')
    const gauges = make('div', 'detailGauges')
    const activity = make('section', 'activity')
    const operations = make('div', 'detailOperations')
    const usage = make('span', 'usageTime')
    const guide = make('details', 'connectionHelp')
    const command = 'ninoid-cloud -p my-project '
    guide.append(
      make('summary', '', t('connectCli')),
      make('p', '', t('profileHelp')),
      make(
        'pre',
        '',
        command +
          'computer hold ' +
          initial.name +
          '\n' +
          command +
          'terminal ' +
          initial.name +
          '\n' +
          command +
          'computer release ' +
          initial.name +
          ' --wait',
      ),
    )
    if (initial.sessionModes.includes('ssh')) {
      guide.append(
        make('p', '', t('sshHelp')),
        make('pre', 'sshCommand', command + 'ssh ' + initial.name),
      )
    }
    const content = make('div', 'wide machineDetail')
    content.append(
      ...[titleLine, gauges, usage, operations, starter(initial.preset), guide, activity].filter(
        Boolean,
      ),
    )
    let next,
      timer,
      signature,
      latest = initial
    function move(open) {
      next = open
      dialog.close()
    }
    function meter(key, used, max, unit, format = null) {
      const panel = make('div', 'measure')
      const unitLabel =
        used == null ? '—' : Number(used.toFixed(2)).toLocaleString(document.documentElement.lang)
      panel.append(
        make('span', '', t(key)),
        make('strong', '', format ? format(used, max) : unitLabel + ' / ' + max + ' ' + unit),
      )
      if (used != null) {
        const track = make('progress')
        track.max = max
        track.value = Math.min(used, max)
        track.setAttribute('aria-label', t(key))
        panel.append(track)
      }
      return panel
    }
    function action(row, op, help) {
      return btn(op, () =>
        move(() =>
          edit(
            t(op) + ' · ' + row.name,
            t(help),
            [],
            {
              op: 'computer.' + op,
              computer: row.name,
              ...(op === 'restart' ? { generation: row.generation } : {}),
            },
            op === 'restart',
          ),
        ),
      )
    }
    function remove(row) {
      const check = field('confirm', '', 'text', { wide: true, label: 'repeatName' })
      check.querySelector('input').placeholder = row.name
      edit(
        t('deleteComputer') + ' · ' + row.name,
        t(row.home === 'local' ? 'deleteLocalHome' : 'deleteComputerHelp'),
        [check],
        (v) => {
          if (v.confirm !== row.name)
            throw Object.assign(new Error(), { code: 'confirmation_required' })
          return { op: 'computer.delete', computer: row.name, confirm: v.confirm }
        },
        true,
      )
      $('submit').textContent = t('deleteComputer')
    }
    function diskSize(bytes) {
      if (bytes < 1024) return bytes + ' B'
      const unit = bytes >= 2 ** 30 ? 3 : bytes >= 2 ** 20 ? 2 : 1
      return (bytes / 1024 ** unit).toFixed(1) + ' ' + ['B', 'KiB', 'MiB', 'GiB'][unit]
    }
    function show(row, failed = false) {
      const online = row.state === 'ready' && row.online && !failed
      const stopped = ['stopped', 'sleeping'].includes(row.state)
      const reading = online ? row.metrics : null
      const home = online && row.home === 'local' ? row.homeUsage : null
      const status =
        failed || (row.state === 'ready' && !row.online)
          ? 'offline'
          : row.state === 'ready' && row.owner_mode
            ? 'held'
            : row.state
      titleLine.replaceChildren(
        state(status),
        make(
          'span',
          '',
          title(row.preset) + '  ·  Linux  ·  ' + row.runtime + '  ·  ' + row.offer.region,
        ),
        make('span', 'estimate', estimated(row.offer, row.cpu, row.mem, row.storage_mib)),
      )
      const drive = row.storage_mib
        ? meter('savedStorage', row.drive_bytes / 1048576, row.storage_mib, 'MiB')
        : null
      const quota =
        home?.usedBytes != null &&
        home.limitBytes > 0 &&
        home.limitInodes > 0 &&
        home.usedInodes != null
      const disk = quota
        ? meter(
            'diskUsed',
            home.usedBytes,
            home.limitBytes,
            '',
            (used, limit) => diskSize(used) + ' / ' + diskSize(limit),
          )
        : home
          ? cell(diskSize(home.allocatedBytes), t(home.partial ? 'diskPartial' : 'diskUsed'))
          : cell('/workspace', t('localHome'))
      gauges.classList.toggle('meteredHome', quota)
      gauges.replaceChildren(
        meter('cpuLoad', reading?.cpuMilli, row.cpu, 'mCPU'),
        meter('memoryLoad', reading ? reading.memoryBytes / 1048576 : null, row.mem, 'MiB'),
        drive || (row.home === 'local' ? disk : cell(t('projectOnly'), t('storageMiB'))),
      )
      if (quota)
        gauges.append(
          meter(
            'diskInodes',
            home.usedInodes,
            home.limitInodes,
            '',
            (used, limit) => used + ' / ' + limit,
          ),
        )
      usage.textContent = failed
        ? t('network')
        : reading
          ? [
              t('sampleTime') + ' ' + localTime(reading.sampled),
              t('threads') + ' ' + reading.processes,
            ].join('  ·  ')
          : t(online ? 'pendingReadings' : 'noReadings')
      const important = JSON.stringify([
        status,
        row.generation,
        row.busy,
        row.queue,
        row.workspace_state,
        row.config_version,
        row.offer.version,
        failed,
      ])
      if (signature !== important) {
        signature = important
        const live = online && ['idle', 'live'].includes(row.workspace_state)
        const connect = (mode) =>
          btn(
            row.owner_mode ? mode : mode === 'terminal' ? 'holdTerminal' : 'holdDesktop',
            () =>
              move(() => {
                const open = () => viewer.show({ ...row, owner_mode: true }, mode)
                if (row.owner_mode) open()
                else
                  edit(
                    t('hold') + ' · ' + row.name,
                    t('holdHelp'),
                    [],
                    { op: 'computer.hold', computer: row.name },
                    false,
                    open,
                  )
              }),
            mode === 'terminal' ? 'primary' : '',
          )
        const changeable = !row.busy && !row.queue && !row.owner_mode
        operations.replaceChildren(
          buttons(
            live && !row.busy && row.sessionModes.includes('terminal') && connect('terminal'),
            live && !row.busy && row.sessionModes.includes('desktop') && connect('desktop'),
            online && changeable && action(row, 'restart', 'restartHelp'),
            online && changeable && action(row, 'sleep', 'stopHelp'),
            online && changeable && action(row, 'stop', 'stopHelp'),
            !failed && stopped && action(row, 'start', 'check'),
            !failed &&
              row.storage_mib > 0 &&
              (live || stopped) &&
              btn('autosave', () => move(() => autosave(row))),
            !failed && stopped && btn('resize', () => move(() => resize(row))),
            !failed && stopped && btn('deleteComputer', () => move(() => remove(row)), 'danger'),
          ),
        )
      }
      const activityLog = make('div', 'eventList')
      for (const event of (row.recent || []).slice(0, 5)) {
        const line = make('div', 'historyLine')
        const code = event.kind.split('.')[1]
        const label = {
          placed: 'assigned',
          checkpoint: 'saveWork',
          autosave: 'autosave',
          save_failed: 'failed',
          create: 'create',
          ready: 'ready',
          start: 'start',
          restart: 'restart',
          resize: 'resize',
          hold: 'hold',
          release: 'release',
          save: 'saveWork',
          saved: 'saveWork',
          sleep: 'sleep',
          stop: 'stop',
          removed: 'stopped',
          open: 'connect',
        }[code]
        line.append(
          make('span', '', label ? t(label) : event.kind),
          make('time', '', localTime(event.at)),
        )
        activityLog.append(line)
      }
      const facts = make('div', 'machineFacts')
      facts.append(
        cell(row.generation, t('generation')),
        cell(row.revision, t('version')),
        row.home === 'local'
          ? cell(t('localHome'), t('diskType'))
          : cell(row.drive_version, t('driveRevision')),
        cell(row.queue, t('queue')),
      )
      activity.replaceChildren(facts)
      if (home) {
        const summary = [
          '/workspace',
          t('diskFiles') + ' ' + home.files,
          t('diskLogical') + ' ' + diskSize(home.logicalBytes),
          home.limitBytes === null
            ? t('diskUnbounded')
            : t('diskLimit') + ' ' + diskSize(home.limitBytes),
          localTime(home.sampled),
        ]
        activity.append(make('span', 'usageTime diskUsage', summary.join('  ·  ')))
        if (quota && home.usedBytes >= home.limitBytes * 0.9)
          activity.append(make('span', 'warning', t('diskNearFull')))
        if (quota && home.usedInodes >= home.limitInodes * 0.9)
          activity.append(make('span', 'warning', t('inodesNearFull')))
        if (home.partial) activity.append(make('span', 'warning', t('diskPartialHint')))
      }
      if (row.home === 'local') activity.append(make('span', 'usageTime', t('localHomeHint')))
      if (row.storage_mib > 0) {
        const summary = [t('autosave') + ' · ' + interval(row.autosave_seconds)]
        if (row.autosaving) summary.push(t('saving'))
        if (row.saved_at) summary.push(t('lastSave') + ' ' + localTime(row.saved_at))
        if (row.autosave_due) summary.push(t('nextSave') + ' ' + localTime(row.autosave_due))
        activity.append(make('span', 'usageTime', summary.join('  ·  ')))
      }
      if (row.home === 'local' && row.homeService && online) {
        const service = row.homeService
        const labels = {
          disabled: 'startupOff',
          starting: 'startupStarting',
          running: 'startupRunning',
          backoff: 'startupRetry',
          invalid: 'startupInvalid',
          failed: 'startupFailed',
        }
        const text = [t('startupTitle') + ' · ' + t(labels[service.state] || 'noReadings')]
        if (service.starts) text.push(t('startupCount') + ' ' + service.starts)
        if (service.exit !== null) text.push(t('startupExit') + ' ' + service.exit)
        if (row.recoveries) text.push(t('recoveryCount') + ' ' + row.recoveries)
        activity.append(make('span', 'usageTime serviceState', text.join('  ·  ')))
        if (service.state === 'disabled')
          activity.append(make('span', 'usageTime', t('startupHint')))
        const plan = service.schedule
        if (plan?.invalid) activity.append(make('span', 'warning', t('scheduleError')))
        else if (plan?.total) {
          const summary = [
            t('scheduleTitle') + ' · ' + plan.enabled + '/' + plan.total + ' ' + t('scheduleOn'),
          ]
          if (plan.running) summary.push(t('startupRunning'))
          if (plan.failed) summary.push(t('scheduleFailed') + ' ' + plan.failed)
          if (plan.next) summary.push(t('scheduleNext') + ' ' + localTime(plan.next * 1000))
          activity.append(make('span', 'usageTime scheduleState', summary.join('  ·  ')))
        } else if (plan) activity.append(make('span', 'usageTime scheduleState', t('scheduleHint')))
      }
      if (row.started)
        activity.append(make('span', 'usageTime', t('booted') + ' ' + localTime(row.started)))
      if (row.issue) activity.append(make('span', 'warning', t('lastIssue') + ' · ' + t(row.issue)))
      if (activityLog.childNodes.length)
        activity.append(make('strong', '', t('recentActivity')), activityLog)
    }
    async function update() {
      const signal = controller.signal
      if (signal.aborted || identity() !== owner || !dialog.open || !content.isConnected) return
      try {
        const row = await rpc({ op: 'computer.get', computer: initial.name }, undefined, signal)
        if (signal.aborted || !dialog.open) return
        latest = row
        show(row)
      } catch (e) {
        if (signal.aborted || !dialog.open) return
        show(latest, true)
        if (e.code === 'denied' || e.code === 'not_found') {
          usage.textContent = errorText(e)
          return
        }
      }
      timer = setTimeout(update, 2000)
    }
    show(initial)
    edit(initial.name, t(initial.home === 'local' ? 'diskHelp' : 'detailHelp'), [content], null)
    dialog.addEventListener(
      'close',
      () => {
        controller.abort()
        clearTimeout(timer)
        if (identity() === owner) next?.()
      },
      { once: true },
    )
    update()
  }
  return { picker, title, details }
}
