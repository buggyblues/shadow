// Project-only release forms. Upload explicit UTF-8 files or publish a
// pinned selection. Never populate an editor with previous release source.
export function releaseForms({ $, t, make, btn, buttons, field, edit, dialog, identity }) {
  function extensions(kind) {
    const scripts = ['.py', '.js', '.mjs', '.cjs']
    return kind === 'app' ? ['.html', ...scripts] : scripts
  }
  function validEntry(kind, path) {
    return extensions(kind).some((suffix) => path.endsWith(suffix))
  }
  function entryPaths(snapshot, kind) {
    return snapshot.paths.filter((path) => validEntry(kind, path))
  }
  function publish(kind, pc, snapshot) {
    const candidates = entryPaths(snapshot, kind)
    const action = kind === 'bot' ? 'publishBot' : 'publishApp'
    const initial = candidates.includes('index.html') ? 'index.html' : candidates[0]
    const entry = field('entry', initial, candidates, { wide: true })
    const selector = entry.querySelector('select')
    const choices = make('fieldset', 'wide releasePaths')
    choices.append(make('legend', '', t('dependencies')))
    const options = snapshot.paths.map((path, i) => {
      const label = make('label')
      const box = make('input')
      box.type = 'checkbox'
      box.name = 'dependency' + i
      label.append(box, make('bdi', '', path))
      choices.append(label)
      return { label, box, path }
    })
    const sync = () => {
      for (const { label, box, path } of options) {
        label.hidden = path === selector.value
        if (label.hidden) box.checked = false
      }
    }
    selector.onchange = sync
    sync()
    const key = crypto.randomUUID()
    const fields = [
      serviceName(),
      field('version', 0, 'number', { min: 0, label: 'baseVersion' }),
      entry,
      ...(options.length > 1 ? [choices] : []),
      ...resources(),
    ]
    edit(
      t(action) +
        ' · ' +
        pc.name +
        ' / ' +
        snapshot.name +
        ' · ' +
        t('revision') +
        ' ' +
        snapshot.revision,
      t('publishHelp'),
      fields,
      (v) => ({
        op: kind + '.publish',
        name: v.name,
        computer: pc.name,
        snapshotId: snapshot.id,
        include: options
          .filter(({ box, path }) => box.checked && path !== v.entry)
          .map(({ path }) => path),
        entry: v.entry,
        version: v.version,
        runtime: v.runtime,
        cpu: v.cpu,
        mem: v.mem,
        key,
      }),
      false,
      kind === 'bot' ? 'bots' : 'apps',
    )
    $('submit').textContent = t(action)
  }
  function serviceName(row, wide = false) {
    const name = field('name', row?.name || '', 'text', { wide, label: 'publicName' })
    const input = name.querySelector('input')
    input.readOnly = Boolean(row)
    input.maxLength = 48
    input.pattern = '[a-z0-9]([a-z0-9\\-]{0,46}[a-z0-9])?'
    return name
  }
  function resources(row) {
    return [
      field(
        'runtime',
        row?.runtime || 'systrap',
        identity().allowRunc ? ['systrap', 'runc'] : ['systrap'],
      ),
      field('cpu', row?.cpu || 250, 'number', { min: 100, max: 4000 }),
      field('mem', row?.mem || 128, 'number', { min: 64, max: 4096 }),
    ]
  }
  function releaseEditor(kind) {
    const bot = kind === 'bot'
    const entry = field('entry', bot ? 'main.py' : 'index.html')
    const filename = entry.querySelector('input')
    const fileNamePattern = /^[a-zA-Z0-9][a-zA-Z0-9._\-]{0,95}$/
    filename.pattern = fileNamePattern.source
    const code = field('program', '', 'textarea', { wide: true })
    const source = code.querySelector('textarea')
    source.spellcheck = false
    source.rows = 8
    const picker = make('input')
    picker.hidden = true
    picker.type = 'file'
    picker.accept = extensions(kind).join(',')
    const choose = btn('chooseSource', () => picker.click())
    const size = make('small')
    size.setAttribute('role', 'status')
    const example = btn('useSample', async () => {
      await load(async () => {
        if (!bot)
          return [
            'index.html',
            '<!doctype html>\n<meta charset="utf-8">\n<title>Ninoid</title>\n<main><h1>' +
              t('firstSite') +
              '</h1><p>' +
              t('siteText') +
              '</p></main>\n',
          ]
        const response = await fetch('/examples/notes.py', {
          credentials: 'omit',
          redirect: 'error',
          signal: AbortSignal.timeout(9000),
        })
        if (!response.ok) throw new Error()
        return ['notes.py', await response.text()]
      }, 'sampleError')
    })
    const upload = buttons(choose, example, size)
    upload.classList.add('wide', 'sourceActions')
    upload.append(picker)
    const encoder = new TextEncoder()
    const limit = 96 * 1024
    const bytes = (name, program) => encoder.encode(name).length + encoder.encode(program).length
    function showSize() {
      const count = bytes(filename.value, source.value)
      size.textContent = source.value ? count + ' / ' + limit + ' B' : t('sourceLimit')
      size.classList.toggle('error', count > limit)
    }
    showSize()
    const valid = (name, program) =>
      validEntry(kind, name) &&
      program.trim() &&
      !program.includes('\0') &&
      bytes(name, program) <= limit
    // The old buffer remains editable on failure but cannot be submitted by
    // accident. A source edit or a successful read clears the failed selection.
    let blocked = false
    let reading = false
    function update(error = '') {
      blocked = Boolean(error)
      $('editError').textContent = error ? t(error) : ''
      $('submit').disabled = reading || blocked
      example.disabled = reading || source.value.length > 0
      choose.disabled = picker.disabled = source.readOnly = filename.readOnly = reading
      showSize()
    }
    async function load(read, failure) {
      if (reading) return
      reading = true
      update()
      let error = ''
      try {
        const [name, text] = await read()
        if (!picker.isConnected || !dialog.open) return
        if (!valid(name, text) || !fileNamePattern.test(name)) throw new Error()
        source.value = text
        filename.value = name
      } catch {
        error = failure
      } finally {
        reading = false
        if (picker.isConnected && dialog.open) {
          picker.value = ''
          update(error)
        }
      }
    }
    filename.oninput = showSize
    source.oninput = () => update()
    picker.onchange = () => {
      const file = picker.files[0]
      if (!file) return
      return load(async () => {
        if (file.size > limit || !file.size) throw new Error()
        return [
          file.name,
          new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()),
        ]
      }, 'badUpload')
    }
    function files(v) {
      if (reading || blocked || !valid(v.entry, v.program))
        throw Object.assign(new Error(), { code: 'badUpload' })
      return { [v.entry]: v.program }
    }
    return { entry, fields: [upload, code], files }
  }
  function deploy(kind, row) {
    const bot = kind === 'bot'
    const editor = releaseEditor(kind)
    const key = crypto.randomUUID()
    edit(
      (row ? t('newVersion') : t(bot ? 'newBot' : 'newApp')) +
        (row ? ' · ' + row.name + ' → v' + (row.version + 1) : ''),
      t(bot ? 'botHelp' : 'appHelp'),
      [serviceName(row, true), editor.entry, ...resources(row), ...editor.fields],
      (v) => ({
        op: kind + '.deploy',
        name: v.name,
        version: row?.version || 0,
        key,
        runtime: v.runtime,
        cpu: v.cpu,
        mem: v.mem,
        entry: v.entry,
        files: editor.files(v),
      }),
      false,
      row ? null : bot ? 'bots' : 'apps',
    )
    $('submit').textContent = t('deploy')
  }

  function create(kind) {
    return btn(kind === 'bot' ? 'newBot' : 'newApp', () => deploy(kind), 'primary')
  }
  return { entryPaths, publish, deploy, create }
}
