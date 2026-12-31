import { sessionTools } from './agent.js'
import { computerViews } from './computers.js'
import { productViews } from './products.js'
import { viewer } from './viewer.js'
import { languages, translate } from './locales.js'

const $ = (id) => document.getElementById(id)
let language = navigator.language.startsWith('zh') ? 'zh-CN' : 'en'
const t = (key) => translate(language, key)
const localTime = (s) => (s ? new Date(s).toLocaleString(language, { hour12: false }) : t('noData'))
const number = (v) =>
  v == null ? t('noData') : Number(v).toLocaleString(language, { maximumFractionDigits: 2 })
let token = '',
  identity = null,
  tab = '',
  cursor = 0,
  revision = 0,
  session = 0,
  running = false
const adminViews = ['nodes', 'fleet', 'tenants', 'grants', 'usage', 'audit']
const projectViews = ['hosting', 'bots', 'apps', 'computers', 'tasks', 'artifacts', 'events']
let hourlyPrice
const kinds = { fleet: '', usage: '' }
const kindName = (value) =>
  t({ computer: 'computerKind', app: 'appKind', bot: 'botKind' }[value] || 'allKinds')
function kindFilter() {
  const filter = make('select', 'kindFilter')
  filter.setAttribute('aria-label', t('workloadKind'))
  for (const kind of ['', 'computer', 'bot', 'app']) {
    filter.append(new Option(kindName(kind), kind))
  }
  filter.value = kinds[tab]
  filter.onchange = () => {
    kinds[tab] = filter.value
    cursor = 0
    refresh()
  }
  return filter
}
const formatCost = (amount) =>
  amount == null
    ? t('noData')
    : Number(amount).toLocaleString(language, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 6,
      })
let pendingOnly = false
const ops = {
  nodes: 'node.list',
  fleet: 'fleet.list',
  tenants: 'tenant.list',
  grants: 'project.list',
  computers: 'computer.list',
  bots: 'bot.list',
  apps: 'app.list',
  tasks: 'task.list',
  artifacts: 'artifact.list',
}
const dialog = $('editor')
const ui = {
  $,
  t,
  make,
  btn,
  buttons,
  rpc,
  errorText,
  note,
  cell,
  state,
  localTime,
  field,
  edit,
  refresh,
  ask,
  dialog,
  identity: () => identity,
}
const sessionTask = sessionTools(ui)
const computers = computerViews(ui)
let choosing = false
const products = productViews(ui)
const screen = viewer(ui)
function make(tag, cls = '', text = '') {
  const el = document.createElement(tag)
  if (cls) el.className = cls
  el.textContent = text
  return el
}
function btn(key, action, cls = '') {
  const el = make('button', cls, t(key))
  el.type = 'button'
  el.onclick = action
  return el
}
function note(text = '', error = false) {
  $('notice').className = error ? 'error' : ''
  $('notice').textContent = text
}
function errorText(e) {
  if (e.name === 'AbortError') return t('interrupted')
  if (
    [
      'assetLimit',
      'hold_required',
      'save_first',
      'workspace_limit',
      'unsupported_entry',
      'workspace_changed',
      'invalid_release',
      'invalid_source',
      'invalid_name',
      'stale_version',
      'stale_offer',
      'storage_shrink',
      'stop_first',
      'stale_target',
      'confirmation_required',
      'invalid_configuration',
      'invalid_context',
      'human_control',
      'no_eligible_computer',
      'preset_mismatch',
      'binding_quota',
      'binding_conflict',
      'offline',
      'tool_unavailable',
      'deleted',
      'not_found',
      'deploying',
      'upstream_unavailable',
      'disk_pool_full',
      'runtime_unavailable',
      'no_eligible_node',
      'not_ready',
      'invalid_event',
      'badUpload',
      'badChecksum',
      'artifact_quota',
      'stale_policy',
      'wrong_cluster',
      'invalid_policy',
      'incompatible_computers',
      'reservation_conflict',
      'capacity_reserved',
      'drain_first',
      'budget_currency',
      'budget_below_committed',
      'project_spend_limit',
      'tenant_spend_limit',
      'invalidCeiling',
      'move_capacity',
      'move_in_progress',
      'disk_pinned',
      'wrongUnit',
      'invalid_reservation',
    ].includes(e.code)
  )
    return t(e.code)
  if (e.code === 'busy') return t('resourceBusy')
  if (e.code === 'denied') return t('noAccess')
  if (e.code === 'badJson') return t('badJson')
  return e.code ? t('error') + ' · ' + e.code : t('network')
}
async function rpc(q, credential = token, abort = null) {
  const response = await fetch('/api/compute/v1/request', {
    method: 'POST',
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    signal: abort ? AbortSignal.any([abort, AbortSignal.timeout(9000)]) : AbortSignal.timeout(9000),
    body: JSON.stringify(q),
    headers: { Authorization: 'Bearer ' + credential, 'Content-Type': 'application/json' },
  })
  const data = await response.json()
  if (!response.ok || data.error) throw Object.assign(new Error(), { code: data.error })
  return data
}
function translatePage() {
  document.documentElement.lang = language
  document.title = t('title') + ' · ' + t('brand')
  $('locale').value = language
  $('locale').setAttribute('aria-label', t('lang'))
  for (const el of document.querySelectorAll('[data-i]')) el.textContent = t(el.dataset.i)
  if (identity) showTab(tab, cursor)
}
function signout() {
  session++
  revision++
  token = ''
  identity = null
  pendingOnly = false
  hourlyPrice = undefined
  kinds.fleet = kinds.usage = ''
  running = false
  screen.disconnect()
  if (dialog.open) dialog.close()
  $('login').reset()
  $('auth').hidden = false
  $('workspace').hidden = true
  $('signout').hidden = true
  for (const id of ['panel', 'metrics', 'nav', 'scope', 'heading', 'fields', 'role', 'updated'])
    $(id).replaceChildren()
  note()
  $('credential').focus()
}
$('login').onsubmit = async (e) => {
  e.preventDefault()
  const secret = $('credential').value
  $('credential').value = ''
  const send = e.currentTarget.querySelector('button')
  send.disabled = true
  try {
    const result = await rpc({ op: 'whoami' }, secret)
    identity = result
    token = secret
    session++
    $('signout').hidden = false
    $('workspace').hidden = false
    $('auth').hidden = true
    showTab(result.role === 'admin' ? 'nodes' : result.access ? 'computers' : 'hosting')
    $('refresh').focus()
  } catch (err) {
    note(errorText(err), true)
    $('credential').focus()
  } finally {
    send.disabled = false
  }
}
$('locale').onchange = (e) => {
  if (languages.includes(e.target.value)) language = e.target.value
  note()
  translatePage()
}
$('signout').onclick = signout
$('refresh').onclick = () => {
  note()
  refresh()
}
$('close').onclick = () => dialog.close()
dialog.onclose = () => {
  $('fields').replaceChildren()
  $('editForm').onsubmit = null
  $('editError').textContent = ''
}
dialog.oncancel = (e) => {
  if (running) e.preventDefault()
}
function field(key, value, type = 'text', limits = {}) {
  const label = make('label', limits.wide ? 'wide' : '')
  label.append(make('span', '', t(limits.label || key)))
  const input = make(Array.isArray(type) ? 'select' : type === 'textarea' ? 'textarea' : 'input')
  if (Array.isArray(type)) {
    for (const option of type) input.append(new Option(option, option))
  } else if (type === 'textarea') input.rows = 4
  else input.type = type
  input.name = key
  if (type === 'checkbox') input.checked = value
  else {
    input.value = value
    input.required = true
    if (type === 'text') input.pattern = '[a-zA-Z0-9][a-zA-Z0-9._\\-]{0,63}'
    if (type === 'number') {
      input.min = limits.min ?? 1
      input.max = limits.max ?? 1000000
    }
  }
  label.append(input)
  return label
}
function edit(title, help, fields, request, danger = false, after = null) {
  const gen = session
  $('editTitle').textContent = title
  $('help').textContent = help
  $('fields').replaceChildren(...fields)
  $('submit').disabled = false
  $('submit').hidden = !request
  $('submit').className = danger ? 'primary danger' : 'primary'
  $('submit').textContent = t(fields.length ? 'save' : 'confirm')
  $('close').textContent = t(request ? 'cancel' : 'close')
  $('editForm').onsubmit = async (event) => {
    event.preventDefault()
    if (running || !request) return
    running = true
    $('submit').disabled = true
    $('close').disabled = true
    const values = {}
    for (const el of $('fields').querySelectorAll('input,select,textarea')) {
      values[el.name] =
        el.type === 'number' ? el.valueAsNumber : el.type === 'checkbox' ? el.checked : el.value
    }
    try {
      const body = typeof request === 'function' ? await request(values) : { ...request, ...values }
      if (session !== gen || !dialog.open) return
      const receipt = body ? await rpc(body) : null
      if (session !== gen) return
      if (typeof after === 'function') {
        dialog.addEventListener(
          'close',
          () => {
            if (session === gen && identity) after()
          },
          { once: true },
        )
        dialog.close()
        return
      }
      dialog.close()
      if (after) showTab(after, after === 'tasks' && receipt?.id ? receipt.id - 1 : 0)
      else await refresh()
      note(t('changed'))
    } catch (err) {
      $('editError').textContent = errorText(err)
    } finally {
      running = false
      $('submit').disabled = false
      $('close').disabled = false
    }
  }
  dialog.showModal()
}
function ask(key, name, q, help = 'check', danger = false) {
  return btn(key, () => edit(t(key) + ' · ' + name, t(help), [], q, danger), danger ? 'danger' : '')
}
function tenantForm(row) {
  const current = row ?? {
    pool: 'default',
    weight: 1,
    machines: 2,
    active: 2,
    pending: 16,
    reserved_pending: 0,
    cpu: 1000,
    mem: 288,
    monthly_limit: 0,
  }
  const fields = [
    ...(!row ? [field('tenant', '')] : []),
    field('pool', current.pool),
    field('weight', current.weight, 'number', { max: 100 }),
    field('machines', current.machines, 'number', { max: 256 }),
    field('active', current.active, 'number', { max: 128 }),
    field('pending', current.pending, 'number', { max: 1024, label: 'pendingLimit' }),
    field('reservedPending', current.reserved_pending, 'number', { min: 0, max: 1024 }),
    field('cpu', current.cpu, 'number', { min: 100 }),
    field('mem', current.mem, 'number', { min: 64 }),
    field('monthlyLimit', current.monthly_limit, 'number', { min: 0, max: 2147483647, wide: true }),
    field('allowRunc', !!current.allow_runc, 'checkbox', { wide: true }),
  ]
  edit(row ? t('edit') + ' · ' + row.name : t('newTenant'), t('helpTenant'), fields, {
    op: 'tenant.put',
    tenant: current.name,
  })
}
function reviewPolicy(policy, plan) {
  const rows = []
  const labels = {
    'cluster.configure': 'limit',
    'tenant.put': 'tenants',
    'project.configure': 'grants',
    'node.slots': 'nodes',
  }
  for (const change of plan.changes) {
    const current = change.before
    const target = change.after
    const record = make('div', 'wide policyChange')
    const scope = [target.tenant, target.project, target.node].filter(Boolean).join(' / ')
    record.append(make('strong', '', t(labels[change.op]) + ' · ' + (scope || plan.cluster)))
    for (const [k, v] of Object.entries(target)) {
      if (['tenant', 'project', 'node'].includes(k) || current?.[k] === v) continue
      const format = (value) =>
        typeof value === 'boolean' ? t(value ? 'enabled' : 'disabled') : (value ?? t('noData'))
      const key =
        k === 'pending'
          ? 'pendingLimit'
          : k === 'monthlyLimit' && target.project
            ? 'monthlyTasks'
            : k
      record.append(cell(format(current?.[k]) + ' → ' + format(v), t(key)))
    }
    rows.push(record)
  }
  const hash = cell(plan.fingerprint, t('fingerprint'))
  hash.classList.add('wide', 'digest')
  rows.push(hash)
  const changed = plan.changes.length
  edit(
    t('reviewPolicy') + ' · ' + plan.cluster,
    t(changed ? 'applyHelp' : 'noChanges'),
    rows,
    changed ? { op: 'policy.apply', policy, confirm: plan.fingerprint } : null,
  )
  if (changed) $('submit').textContent = t('apply')
}
async function policyEditor() {
  const gen = session
  try {
    const snapshot = await rpc({ op: 'policy.export' })
    if (gen !== session || dialog.open || tab !== 'tenants') return
    const text = JSON.stringify(snapshot, null, 2)
    const target = field('policyJson', text, 'textarea', { wide: true })
    const input = target.querySelector('textarea')
    input.rows = 12
    input.spellcheck = false
    input.maxLength = 200000
    const download = btn('savePolicy', () => {
      const a = make('a')
      a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
      a.download = snapshot.cluster + '-policy.json'
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 2000)
    })
    const bar = buttons(
      download,
      btn('resetDraft', () => {
        input.value = text
      }),
    )
    bar.classList.add('wide')
    let proposed, review
    edit(
      t('policyEditor') + ' · ' + snapshot.cluster,
      t('policyHelp'),
      [bar, target],
      async (values) => {
        try {
          proposed = JSON.parse(values.policyJson)
        } catch {
          throw transferError('badJson')
        }
        review = await rpc({ op: 'policy.plan', policy: proposed })
      },
      false,
      () => reviewPolicy(proposed, review),
    )
    $('submit').textContent = t('previewPolicy')
  } catch (err) {
    if (gen === session) note(errorText(err), true)
  }
}
// Keep every digit exact up to the JS safe-integer limit. Formatting through
// a fraction of a currency unit can change the final micro-unit.
function amountText(micros) {
  const digits = String(micros).padStart(7, '0')
  const fraction = digits.slice(-6).replace(/0+$/, '')
  return digits.slice(0, -6) + (fraction ? '.' + fraction : '')
}
async function budgetForm(scope = {}) {
  const gen = session
  const page = tab
  try {
    const state = await rpc({ op: 'budget.get', ...scope })
    if (gen !== session || page !== tab || dialog.open) return
    const { period, currency, tenant, project, limitMicros, version } = state
    const title = t('spend') + ' · ' + tenant + (project ? ' / ' + project : '')
    const priced = currency !== null && state.otherCurrencyUnits === 0 && state.unpricedActive === 0
    const display = (value) => (value == null ? t('noData') : currency + ' ' + amountText(value))
    const fields = [
      cell(display(state.committedMicros), t('committed')),
      cell(display(state.activeMicros), t('currentValue')),
      cell(limitMicros == null ? t('noCeiling') : display(limitMicros), t('spendLimit')),
      cell(display(state.availableMicros), t('allowance')),
    ]
    const admin = identity.role === 'admin'
    const help = period + ' UTC · ' + t(priced ? 'spendHelp' : 'budget_currency')
    if (admin && priced) {
      const label = field('ceiling', limitMicros === null ? '' : amountText(limitMicros), 'text', {
        wide: true,
      })
      const input = label.querySelector('input')
      input.inputMode = 'decimal'
      input.pattern = '[0-9]{1,10}([.][0-9]{1,6})?'
      label.querySelector('span').textContent += ' · ' + currency
      fields.push(label)
    }
    if (admin && limitMicros !== null) {
      const target = project || tenant
      const bar = buttons(
        btn(
          'clearCeiling',
          () => {
            edit(
              t('clearCeiling') + ' · ' + target,
              t('clearCeilingHelp'),
              [field('confirm', '', 'text', { label: 'repeatScope', wide: true })],
              { op: 'budget.clear', ...scope, version },
              true,
            )
          },
          'danger',
        ),
      )
      bar.classList.add('wide')
      fields.push(bar)
    }
    edit(
      title,
      help,
      fields,
      admin && priced
        ? ({ ceiling }) => {
            const [major, minor = ''] = ceiling.split('.')
            const limitMicros = Number(major + minor.padEnd(6, '0'))
            if (!Number.isSafeInteger(limitMicros)) throw transferError('invalidCeiling')
            return { op: 'budget.set', ...scope, currency, limitMicros, version }
          }
        : null,
    )
  } catch (err) {
    if (gen === session && page === tab) note(errorText(err), true)
  }
}

function priceForm() {
  const label = field('hourlyPrice', hourlyPrice ?? '', 'text', { wide: true })
  const control = label.querySelector('input')
  control.required = false
  control.pattern = String.raw`[0-9]{1,8}(\.[0-9]{1,6})?`
  control.inputMode = 'decimal'
  edit(t('estimate'), t('estimateHelp'), [label], (values) => {
    hourlyPrice = values.hourlyPrice || undefined
  })
}
function projectPolicy(row) {
  edit(
    t('limits') + ' · ' + row.tenant + ' / ' + row.project,
    t('limitHelp'),
    [
      field('machines', row.max_machines, 'number', { min: 0, max: 256 }),
      field('active', row.max_active, 'number', { min: 0, max: 128 }),
      field('pending', row.max_pending, 'number', { min: 0, max: 1024, label: 'pendingLimit' }),
      field('cpu', row.max_cpu, 'number', { min: 0 }),
      field('mem', row.max_mem, 'number', { min: 0 }),
      field('monthlyLimit', row.monthly_limit, 'number', {
        min: 0,
        max: 2147483647,
        label: 'monthlyTasks',
      }),
    ],
    { op: 'project.configure', tenant: row.tenant, project: row.project },
  )
}
async function sha(data) {
  const hash = await crypto.subtle.digest('SHA-256', data)
  return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, '0')).join('')
}
function transferError(key) {
  return Object.assign(new Error(), { code: key })
}
function confirmFromDialog(title, help, body, danger = false, after = null) {
  const gen = session
  dialog.addEventListener(
    'close',
    () => {
      if (gen === session && identity) edit(title, help, [], body, danger, after)
    },
    { once: true },
  )
  dialog.close()
}
async function inspectArtifact(item) {
  const gen = session
  const { id, sha256 } = item
  const title = item.source.name + ' · #' + id
  try {
    const live = item.status === 'approved' || item.status === 'pending'
    const receipt = await rpc(
      live ? { op: 'artifact.read', id, sha256 } : { op: 'artifact.get', id },
    )
    if (
      receipt.id !== id ||
      receipt.sha256 !== sha256 ||
      receipt.content_type !== 'image/jpeg' ||
      !(receipt.bytes > 0 && receipt.bytes <= 98304)
    )
      throw transferError('badChecksum')
    const nodes = []
    let url
    if (live) {
      if (typeof receipt.data !== 'string' || receipt.data.length > 131072)
        throw transferError('badChecksum')
      const bytes = Uint8Array.from(atob(receipt.data), (s) => s.charCodeAt(0))
      if (bytes.length !== receipt.bytes || (await sha(bytes)) !== sha256)
        throw transferError('badChecksum')
      if (gen !== session || dialog.open || tab !== 'artifacts') return
      const frame = make('img', 'wide preview')
      frame.alt = t('preview') + ' · ' + receipt.source.name
      url = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }))
      frame.src = url
      nodes.push(frame)
    }
    if (gen !== session || dialog.open || tab !== 'artifacts') return
    const action = (op, key, help, danger = false) =>
      btn(
        key,
        () =>
          confirmFromDialog(
            t(key) + ' · ' + title,
            t(help) + ' · SHA-256 ' + sha256,
            { op: 'artifact.' + op, id, sha256, ...(op === 'remove' ? { confirm: id } : {}) },
            danger,
          ),
        danger ? 'danger' : 'primary',
      )
    const options = buttons(
      live &&
        btn('download', () => {
          const link = make('a')
          link.href = url
          link.download = 'preview-' + id + '.jpg'
          link.click()
        }),
      receipt.status === 'pending' && action('reject', 'reject', 'rejectHelp', true),
      receipt.status === 'pending' && action('approve', 'approve', 'approveHelp'),
      receipt.status === 'approved' && action('remove', 'remove', 'removeVersionHelp', true),
    )
    options.classList.add('wide', 'reviewActions')
    if (live) nodes.push(options)
    const facts = [
      ['taskId', '#' + receipt.job + ' · ' + t('attempt') + ' ' + receipt.attempt],
      ['generation', '#' + receipt.computer + ' · ' + receipt.generation],
      ['runtime', receipt.runtime],
      ['tool', receipt.tool_version],
      ['sourceDigest', receipt.source.sha256],
      ['outputDigest', sha256],
      ['imageId', receipt.image],
    ]
    for (const [key, value] of facts) {
      const node = cell(value, t(key))
      if (value.length > 32) node.classList.add('wide', 'digest')
      nodes.push(node)
    }
    edit(
      title,
      receipt.version
        ? t('version') + ' ' + receipt.version
        : t(receipt.status === 'pending' ? 'awaitingReview' : receipt.status),
      nodes,
      null,
    )
    if (url) dialog.addEventListener('close', () => URL.revokeObjectURL(url), { once: true })
  } catch (err) {
    if (gen === session) note(errorText(err), true)
  }
}
async function assetManager(computer, canRender) {
  const gen = session
  let list
  try {
    list = await rpc({ op: 'asset.list', computer })
  } catch (err) {
    if (gen === session) note(errorText(err), true)
    return
  }
  if (gen !== session || dialog.open) return
  const file = field('source', '', 'file', { wide: true })
  const assetName = field('asset', '', 'text', { wide: true })
  const input = file.querySelector('input')
  const label = assetName.querySelector('input')
  input.onchange = () => {
    const source = input.files[0]
    if (source) {
      label.value = source.name
        .replace(/[^a-zA-Z0-9_.-]/g, '_')
        .replace(/^[^a-zA-Z0-9]/, 'f')
        .slice(0, 64)
    }
  }
  const progress = make('progress', 'wide')
  progress.setAttribute('aria-label', t('progress'))
  progress.hidden = true
  const tray = make('div', 'wide assetList')
  async function transfer(fn) {
    const controller = new AbortController()
    const stop = $('close')
    const original = stop.onclick
    stop.disabled = false
    stop.textContent = t('interrupt')
    stop.onclick = () => controller.abort()
    for (const el of $('fields').querySelectorAll('input,button')) el.disabled = true
    progress.hidden = false
    progress.value = 0
    $('editError').textContent = ''
    const send = (body) => rpc(body, token, controller.signal)
    try {
      await fn(send)
    } finally {
      for (const el of $('fields').querySelectorAll('input,button')) el.disabled = false
      stop.textContent = t('cancel')
      stop.onclick = original
    }
  }
  for (const entry of list.items) {
    const asset = entry.name
    const record = make('div', 'assetRow')
    const label = make('div', '')
    label.append(
      make('strong', '', asset),
      make('small', '', number(entry.received) + ' / ' + number(entry.bytes) + ' B'),
    )
    const download = btn('download', async () => {
      if (running) return
      running = true
      $('submit').disabled = true
      try {
        await transfer(async (send) => {
          const output = new Uint8Array(entry.bytes)
          for (let offset = 0; offset < entry.bytes; offset += 65536) {
            const r = await send({ op: 'asset.read', computer, asset, upload: entry.id, offset })
            const data = Uint8Array.from(atob(r.data), (v) => v.charCodeAt(0))
            if (
              r.offset !== offset ||
              data.length !== Math.min(65536, entry.bytes - offset) ||
              (await sha(data)) !== r.sha256
            )
              throw transferError('badChecksum')
            output.set(data, offset)
            progress.value = (offset + data.length) / entry.bytes
          }
          if ((await sha(output)) !== entry.sha256) throw transferError('badChecksum')
          const link = make('a')
          link.href = URL.createObjectURL(new Blob([output], { type: 'application/octet-stream' }))
          link.download = asset
          link.click()
          setTimeout(() => URL.revokeObjectURL(link.href), 2000)
        })
      } catch (err) {
        $('editError').textContent = errorText(err)
      } finally {
        running = false
        $('submit').disabled = false
      }
    })
    const remove = btn(
      'remove',
      () => {
        dialog.addEventListener(
          'close',
          () =>
            edit(
              t('remove') + ' · ' + asset,
              t('deleteAsset'),
              [],
              { op: 'asset.delete', computer, asset, upload: entry.id, confirm: asset },
              true,
            ),
          { once: true },
        )
        dialog.close()
      },
      'danger',
    )
    const render =
      entry.complete &&
      canRender &&
      btn('renderPreview', () =>
        confirmFromDialog(
          t('renderPreview') + ' · ' + asset,
          t('renderHelp') + ' · ' + computer,
          {
            op: 'task.submit',
            computer,
            key: crypto.randomUUID(),
            tool: 'media.preview',
            input: { asset, sha256: entry.sha256 },
          },
          false,
          'artifacts',
        ),
      )
    record.append(label, buttons(render, entry.complete && download, remove))
    tray.append(record)
  }
  edit(
    t('assets') + ' · ' + computer,
    t('assetHelp'),
    [file, assetName, progress, tray],
    async (values) => {
      const source = input.files[0]
      if (!source || source.size < 1 || source.size > 8388608) throw transferError('assetLimit')
      const asset = values.asset
      await transfer(async (send) => {
        const bytes = new Uint8Array(await source.arrayBuffer())
        const checksum = await sha(bytes)
        const item = await send({
          op: 'asset.begin',
          computer,
          asset,
          bytes: bytes.length,
          sha256: checksum,
        })
        if (item.sha256 !== checksum || item.bytes !== bytes.length)
          throw transferError('badChecksum')
        progress.value = item.received / bytes.length
        for (let offset = item.received; offset < bytes.length; offset += 65536) {
          const part = bytes.subarray(offset, offset + 65536)
          let binary = ''
          for (const byte of part) binary += String.fromCharCode(byte)
          const answer = await send({
            op: 'asset.part',
            computer,
            asset,
            upload: item.id,
            offset,
            data: btoa(binary),
            sha256: await sha(part),
          })
          if (answer.received < offset + part.length) throw transferError('badChecksum')
          progress.value = answer.received / bytes.length
        }
        const result = await send({ op: 'asset.finish', computer, asset, upload: item.id })
        if (!result.complete || result.sha256 !== checksum) throw transferError('badChecksum')
      })
    },
  )
  $('submit').textContent = t('upload')
}

function taskForm(c) {
  const choices = c.tools.filter((name) => !identity.tools || identity.tools.includes(name))
  if (!choices.length) {
    note(t('missingTool'), true)
    return
  }
  edit(
    t('run') + ' · ' + c.name,
    t('taskHelp'),
    [
      field('tool', choices[0], choices, { wide: true }),
      field('input', '{}', 'textarea', { wide: true }),
      field('key', crypto.randomUUID(), 'text', { wide: true }),
    ],
    (v) => {
      try {
        v.input = JSON.parse(v.input)
        if (!v.input || Array.isArray(v.input) || typeof v.input !== 'object') throw new Error()
      } catch {
        throw Object.assign(new Error(), { code: 'badJson' })
      }
      return { op: 'task.submit', computer: c.name, ...v }
    },
    false,
    'tasks',
  )
}
function showTab(name, after = 0) {
  const admin = identity.role === 'admin'
  const views = admin ? adminViews : identity.access ? ['computers', 'tasks'] : projectViews
  if (!views.includes(name)) return
  choosing = false
  revision++
  tab = name
  cursor = after
  note()
  $('scope').textContent = admin ? identity.cluster : identity.tenant + ' / ' + identity.project
  $('role').textContent = t(identity.role)
  $('heading').textContent = $('scope').textContent
  const nav = $('nav')
  nav.replaceChildren()
  for (const item of views) {
    const b = btn(item, () => {
      showTab(item)
      nav.querySelector('[aria-current]').focus()
    })
    if (item === tab) b.setAttribute('aria-current', 'page')
    nav.append(b)
  }
  $('panel').replaceChildren()
  refresh()
}
function metric(key, value, cls = '') {
  const box = make('div', 'metric')
  box.append(make('small', '', t(key)), make('strong', cls, value))
  return box
}
function cell(value, caption = '') {
  const div = make('div', 'cell')
  div.append(make('small', '', caption), value instanceof Node ? value : make('strong', '', value))
  return div
}
function gauge(used, total, key, reserved = 0) {
  const caption = reserved ? t(key) + ' · ' + t('reserved') + ' ' + number(reserved) : t(key)
  const div = cell(number(used) + ' / ' + number(total), caption)
  const bar = make('progress')
  bar.value = total ? Math.min(1, used / total) : 0
  bar.setAttribute('aria-label', t(key))
  div.append(bar)
  return div
}
function state(key) {
  return make(
    'span',
    'chip ' +
      (['online', 'enabled', 'ready', 'succeeded', 'approved', 'serving'].includes(key)
        ? 'ok'
        : ['failed', 'offline', 'unknown', 'expired', 'disabled'].includes(key)
          ? 'error'
          : 'warn'),
    t(key),
  )
}
function buttons(...els) {
  const box = make('div', 'actions')
  box.append(...els.filter(Boolean))
  return box
}
function moveDialog(row, replan) {
  const source = replan ? row.movingTo : row.node
  edit(
    t(replan ? 'replan' : 'move') +
      ' · #' +
      row.id +
      ' · ' +
      source +
      ' · ' +
      t('generation') +
      ' ' +
      row.generation,
    t(replan ? 'replanHint' : 'moveHint'),
    [
      field('destination', '', 'text', { wide: true }),
      field('confirm', '', 'number', {
        wide: true,
        max: Number.MAX_SAFE_INTEGER,
        label: 'confirmUnit',
      }),
    ],
    ({ destination, confirm }) => {
      if (confirm !== row.id) throw Object.assign(new Error(), { code: 'wrongUnit' })
      if (destination === source) throw Object.assign(new Error(), { code: 'no_eligible_node' })
      return {
        op: replan ? 'fleet.replan' : 'fleet.move',
        id: row.id,
        node: source,
        generation: row.generation,
        destination,
        confirm,
      }
    },
    true,
  )
}
function item(row) {
  const el = make('article', 'item')
  const named = cell(row.name ?? '', row.pool ?? '')
  if (tab === 'nodes') {
    if (row.diskCapacity) {
      const { reserved, slots, mib } = row.diskCapacity
      named.append(
        make(
          'small',
          '',
          t('diskSlots') + ' ' + reserved + ' / ' + slots + ' · ' + number(mib) + ' MiB',
        ),
      )
    }
    el.append(
      named,
      cell(
        state(!row.online ? 'offline' : row.draining ? 'draining' : 'online'),
        (row.owner || t('shared')) + ' · ' + row.runtimes.join(' / '),
      ),
      gauge(row.reservedCpu, row.cpu, 'cpu'),
      gauge(row.reservedMem, row.mem, 'mem'),
      gauge(row.running, Math.min(row.slots, row.host_slots || row.slots), 'slots'),
      buttons(
        row.enabled &&
          ask(
            row.draining ? 'resume' : 'drain',
            row.name,
            { op: row.draining ? 'node.resume' : 'node.drain', node: row.name },
            row.draining ? 'check' : 'drainHelp',
          ),
        btn('changeSlots', () =>
          edit(
            t('changeSlots') + ' · ' + row.name,
            t('check'),
            [field('slots', row.slots, 'number', { max: 128, wide: true })],
            { op: 'node.slots', node: row.name },
          ),
        ),
      ),
    )
  } else if (tab === 'fleet') {
    const idle =
      row.draining &&
      row.online &&
      row.state === 'ready' &&
      !row.owner_mode &&
      !row.busy &&
      !row.queued
    const target =
      '#' +
      row.id +
      ' · ' +
      (row.node || t('noData')) +
      ' · ' +
      t('generation') +
      ' ' +
      row.generation
    el.append(
      cell(row.tenant + ' / ' + row.project, kindName(row.kind) + ' · #' + row.id),
      cell(
        row.movingTo ? (row.node || t('detached')) + ' → ' + row.movingTo : row.node || t('noData'),
        row.runtime +
          ' · ' +
          t('generation') +
          ' ' +
          row.generation +
          (row.diskPinned ? ' · ' + t('pinned') : ''),
      ),
      cell(
        state(
          row.state === 'ready' && !row.online
            ? 'offline'
            : row.state === 'ready' && row.owner_mode
              ? row.workspace_state === 'saving'
                ? 'saving'
                : 'held'
              : row.state,
        ),
        t('status'),
      ),
      cell(
        number(row.queued) + ' / ' + number(row.busy ? 1 : 0),
        t('queue') + ' / ' + t('running'),
      ),
      cell(number(row.cpu) + ' / ' + number(row.mem), t('resources')),
      buttons(
        idle && !row.diskPinned && btn('move', () => moveDialog(row, false)),
        row.movingTo &&
          !row.node &&
          row.state === 'pending' &&
          btn('replan', () => moveDialog(row, true)),
        row.kind === 'computer' &&
          idle &&
          ask(
            'sleep',
            target,
            {
              op: 'fleet.sleep',
              id: row.id,
              node: row.node,
              generation: row.generation,
              confirm: row.id,
            },
            'drainIdle',
            true,
          ),
      ),
    )
  } else if (tab === 'tenants') {
    el.append(
      named,
      cell(state(row.enabled ? 'enabled' : 'disabled'), t('weight') + ' × ' + row.weight),
      gauge(row.running, row.active, 'running'),
      gauge(row.queued, row.pending, 'queue', row.reserved_pending),
      buttons(
        btn('edit', () => tenantForm(row)),
        btn('spend', () => budgetForm({ tenant: row.name })),
        ask(
          row.enabled ? 'disable' : 'enable',
          row.name,
          { op: row.enabled ? 'tenant.disable' : 'tenant.enable', tenant: row.name },
          row.enabled ? 'disableHelp' : 'check',
          row.enabled,
        ),
      ),
    )
  } else if (tab === 'grants') {
    el.append(
      cell(row.project, row.tenant),
      cell(
        state(
          !row.enabled
            ? 'disabled'
            : new Date(row.expires) <= new Date()
              ? 'expiredTag'
              : 'enabled',
        ),
        t('status'),
      ),
      cell(row.revision, t('revision')),
      cell(localTime(row.expires), t('expires')),
      buttons(
        btn('limits', () => projectPolicy(row)),
        btn('spend', () => budgetForm({ tenant: row.tenant, project: row.project })),
        row.enabled &&
          ask(
            'revoke',
            row.tenant + ' / ' + row.project,
            { op: 'project.revoke', tenant: row.tenant, project: row.project },
            'revokeHelp',
            true,
          ),
      ),
    )
  } else if (tab === 'usage') {
    el.append(
      cell(row.project, row.tenant),
      cell(kindName(row.kind), row.runtime),
      cell(number(row.succeeded) + ' / ' + number(row.total), t('succeeded') + ' / ' + t('total')),
      cell(number(row.service_seconds), t('service')),
      cell(number(row.cpu_us == null ? null : row.cpu_us / 1e6), t('cpuTime')),
      cell(number(row.peak_bytes == null ? null : row.peak_bytes / 1048576), t('peak')),
      cell(number(row.allocated_node_seconds), t('allocatedTime')),
      ...(hourlyPrice === undefined
        ? []
        : [cell(formatCost(row.allocated_cost), t('allocatedCost'))]),
    )
  } else if (tab === 'bots' || tab === 'apps') {
    return products.card(row)
  } else if (tab === 'computers') {
    const action = (verb, help) =>
      ask(verb, row.name, { op: 'computer.' + verb, computer: row.name }, help)
    const ready = row.state === 'ready' && row.online
    const canControl = !identity.access && ready && row.owner_mode
    const editing = row.workspace_state !== 'idle'
    const lostWork = row.state === 'failed' && row.issue === 'guest_oom'
    const open = canControl && ['idle', 'live'].includes(row.workspace_state)
    el.append(
      cell(
        row.name,
        computers.title(row.preset) + ' · ' + row.runtime + ' · ' + row.mem + '\u00a0MiB',
      ),
      cell(
        state(
          row.state === 'ready' && !row.online
            ? 'offline'
            : row.state === 'ready' && row.owner_mode
              ? row.workspace_state === 'saving'
                ? 'saving'
                : 'held'
              : row.state,
        ),
        t('status'),
      ),
      cell(row.queue, t('queue')),
      cell(row.revision, t('revision')),
      buttons(
        !identity.access && btn('details', () => computers.details(row, screen)),
        !identity.access &&
          btn('assets', () =>
            assetManager(row.name, ready && !row.owner_mode && row.tools.includes('media.preview')),
          ),
        !identity.access &&
          row.desired !== 'deleted' &&
          btn('snapshots', () => products.snapshots(row)),
        ready && !row.owner_mode && btn('run', () => taskForm(row), 'primary'),
        open &&
          row.sessionModes.includes('terminal') &&
          btn('terminal', () => screen.show(row, 'terminal'), 'primary'),
        open &&
          row.sessionModes.includes('desktop') &&
          btn('desktop', () => screen.show(row, 'desktop')),
        canControl && row.workspace_state === 'live' && btn('saveWork', () => screen.save(row)),
        !identity.access &&
          ((ready && !row.owner_mode) || open) &&
          action(row.owner_mode ? 'release' : 'hold', row.owner_mode ? 'releaseHelp' : 'holdHelp'),
        !identity.access &&
          row.owner_mode &&
          editing &&
          (row.workspace_state !== 'saving' || row.state === 'failed') &&
          ask(
            lostWork ? 'recoverSaved' : 'discardWork',
            row.name,
            {
              op: 'session.discard',
              computer: row.name,
              confirm: row.name,
              ifMatch: { id: row.id, generation: row.generation, workspace_seq: row.workspace_seq },
            },
            lostWork ? 'recoverSavedHelp' : 'discardHelp',
            true,
          ),
        !identity.access && ['stopped', 'sleeping'].includes(row.state) && action('start', 'check'),
        !identity.access && !editing && ready && action('sleep', 'stopHelp'),
        !identity.access &&
          !editing &&
          ['ready', 'pending', 'failed', 'starting'].includes(row.state) &&
          action('stop', 'stopHelp'),
      ),
    )
    if (row.issue) el.append(make('small', 'error wide', t(row.issue)))
  } else if (tab === 'artifacts') {
    el.append(
      cell(row.source.name, '#' + row.id + ' · ' + row.runtime),
      cell(state(row.status === 'pending' ? 'awaitingReview' : row.status), t('status')),
      cell(row.version ?? t('noData'), t('version')),
      cell(localTime(row.created), t('time')),
      buttons(btn('inspect', () => inspectArtifact(row))),
    )
  } else if (tab === 'tasks') {
    el.append(
      cell(
        row.tool,
        '#' +
          row.id +
          (row.selection ? ' · ' + row.selection.computer + ' · ' + row.selection.context : ''),
      ),
      cell(state(row.state), t('status')),
      cell(number(row.waitMs), t('waiting')),
      cell(number(row.runMs), t('duration')),
      buttons(
        btn('details', async () => {
          const gen = session
          try {
            const data = await rpc({ op: 'task.get', id: row.id })
            if (gen === session && !dialog.open)
              edit(
                row.tool + ' #' + row.id,
                row.request_key,
                [make('pre', '', JSON.stringify(data, null, 2))],
                null,
              )
          } catch (err) {
            if (gen === session) note(errorText(err), true)
          }
        }),
        ['running', 'queued'].includes(row.state) &&
          ask('cancelTask', '#' + row.id, { op: 'task.cancel', id: row.id }, 'cancelHelp', true),
      ),
    )
  } else {
    el.append(
      cell(row.kind, '#' + row.id),
      cell([row.tenant, row.project].filter(Boolean).join(' / ') || t('noData'), t('project')),
      cell(row.subject, t('target')),
      cell(localTime(row.at), t('time')),
    )
  }
  return el
}
function paint(result, c, options) {
  const panel = $('panel')
  const head = make('div', 'line')
  const admin = identity.role === 'admin'
  head.append(
    make('h2', '', tab === 'hosting' ? t('myServices') : t(tab) + ' · ' + result.items.length),
  )
  if (admin) {
    $('metrics').replaceChildren(
      metric(
        'scheduler',
        t(!c.schedulerOnline ? 'offline' : c.paused ? 'paused' : 'live'),
        !c.schedulerOnline ? 'error' : c.paused ? 'warn' : 'ok',
      ),
      metric('nodes', c.nodes),
      metric('running', c.running),
      metric('queue', c.queued + ' / ' + c.queue_cap),
    )
    if (tab === 'usage' || tab === 'fleet') head.append(kindFilter())
    if (tab === 'nodes')
      head.append(
        buttons(
          btn('limit', () =>
            edit(
              t('limit'),
              t('check'),
              [field('limit', c.queue_cap, 'number', { max: 4096, wide: true })],
              { op: 'cluster.configure' },
            ),
          ),
          ask(
            c.paused ? 'resume' : 'pause',
            c.name,
            { op: 'cluster.configure', paused: !c.paused },
            c.paused ? 'check' : 'pauseHelp',
          ),
        ),
      )
    if (tab === 'tenants')
      head.append(
        buttons(
          btn('policyEditor', policyEditor),
          btn('newTenant', () => tenantForm(null), 'primary'),
        ),
      )
    if (tab === 'usage')
      head.append(
        make(
          'small',
          '',
          t('reservedTime') +
            ' · ' +
            number(result.reservedSeconds) +
            ' / ' +
            t('busyNodeTime') +
            ' · ' +
            number(result.busyNodeSeconds) +
            (result.allocatedCost == null
              ? ''
              : ' / ' + t('allocatedCost') + ' · ' + formatCost(result.allocatedCost)),
        ),
        btn('estimate', priceForm),
      )
  } else {
    $('metrics').replaceChildren(
      metric('pool', identity.pool),
      metric('active', identity.maxActive),
      metric('capacity', identity.maxQueued),
      metric('expires', new Date(identity.expires).toLocaleDateString(language), 'expiryDate'),
    )
    if (tab === 'artifacts')
      head.append(
        btn(pendingOnly ? 'showAll' : 'pendingOnly', () => {
          pendingOnly = !pendingOnly
          showTab('artifacts')
        }),
      )
    if (tab === 'bots' || tab === 'apps')
      head.append(products.create(tab === 'bots' ? 'bot' : 'app'))
  }
  if (tab === 'hosting') {
    head.append(btn('spend', () => budgetForm()))
    panel.replaceChildren(head, products.overview(result, showTab))
    return
  }
  const children = [head]
  const picker =
    tab === 'computers' && !identity.access && (choosing || (!result.items.length && !cursor))
  if (picker) {
    const close = result.items.length || cursor ? () => showTab('computers') : null
    children.push(computers.picker(head, options, close, () => budgetForm()))
  } else if (tab === 'computers' && !identity.access) {
    head.append(
      btn('spend', () => budgetForm()),
      btn(
        'create',
        () => {
          choosing = true
          refresh()
        },
        'primary',
      ),
    )
  }
  if (!admin && !picker && (tab === 'tasks' || tab === 'computers')) head.append(sessionTask())
  if (admin && tab === 'nodes') {
    const r = c.pressure
    const summary = make('div', 'appTraffic')
    summary.append(
      cell(number(r.appInflight) + ' / ' + number(r.appLimit), t('webConcurrency')),
      cell(number(r.appResponses), t('webResponses')),
      cell(number(r.appThrottled), t('webLimit')),
      cell(number(r.appUncertain), t('webUnknown')),
      cell(number(r.appDeclined), t('webDenied')),
    )
    children.push(summary, make('small', 'muted', t('trafficHelp')))
  }
  const info = {
    bots: 'botsInfo',
    apps: 'appsInfo',
    nodes: 'nodesInfo',
    fleet: 'fleetInfo',
    grants: 'grantsInfo',
    artifacts: 'reviewInfo',
    usage: 'usageInfo',
    tenants: 'queueInfo',
  }[tab]
  if (info) children.push(make('small', '', t(info)))
  if (!picker) {
    if (result.items.length) children.push(...result.items.map(item))
    else children.push(make('div', 'empty', t('noRows')))
  }
  if (
    !picker &&
    (cursor ||
      (result.items.length === 100 &&
        ['events', 'audit', 'tasks', 'computers', 'fleet', 'artifacts', 'bots', 'apps'].includes(
          tab,
        )))
  ) {
    children.push(
      buttons(
        cursor && btn('first', () => showTab(tab)),
        result.items.length === 100 &&
          btn('next', () =>
            showTab(
              tab,
              ['bots', 'apps'].includes(tab) ? result.items.at(-1).name : result.items.at(-1).id,
            ),
          ),
      ),
    )
  }
  panel.replaceChildren(...children)
}
async function refresh() {
  const id = ++revision
  try {
    const [result, summary, options] = await Promise.all([
      tab === 'hosting'
        ? products.list()
        : rpc({
            op: ops[tab] || tab,
            after: tab === 'apps' || tab === 'bots' ? cursor || '' : cursor,
            ...((tab === 'usage' || tab === 'fleet') && kinds[tab] ? { kind: kinds[tab] } : {}),
            ...(tab === 'usage' && hourlyPrice !== undefined ? { hourlyPrice } : {}),
            ...(tab === 'artifacts' && pendingOnly ? { status: 'pending' } : {}),
          }),
      rpc({ op: identity.role === 'admin' ? 'cluster.status' : 'whoami' }),
      tab === 'computers' && !identity.access
        ? rpc({ op: 'computer.options' }).catch(() => null)
        : null,
    ])
    if (id !== revision || dialog.open || screen.active()) return
    if (identity.role === 'project') identity = summary
    paint(result, summary, options)
    $('updated').textContent =
      t('last') + ' ' + new Date().toLocaleTimeString(language, { hour12: false })
  } catch (err) {
    if (id !== revision) return
    if (err.code === 'denied') signout()
    note(errorText(err), true)
  }
}
setInterval(() => {
  if (
    identity &&
    !dialog.open &&
    !screen.active() &&
    !document.hidden &&
    !$('panel').contains(document.activeElement)
  )
    refresh()
}, 5000)
translatePage()
