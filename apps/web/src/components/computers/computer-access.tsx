import type { ShadowAccessRequest, ShadowAccessTicket, ShadowManagedComputer } from '@shadowob/sdk'
import { Button, Input } from '@shadowob/ui'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { fetchApi } from '../../lib/api'
import { downloadFile, uploadFile } from './workspace-files'

export function ticket(id: string, input: ShadowAccessRequest) {
  return fetchApi<ShadowAccessTicket>('/api/cloud/computers/' + id + '/access', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

function Surface({ id, desktop }: { id: string; desktop: boolean }) {
  const { t } = useTranslation()
  const host = useRef<HTMLDivElement>(null)
  const [status, setStatus] = useState('connecting')
  const [attempt, retry] = useState(0)
  useEffect(() => {
    const target = host.current
    if (!target) return
    let disposed = false
    let close = () => {}
    const mode = desktop ? 'desktop' : 'terminal'
    const onStatus = (status: 'connected' | 'closed') => {
      if (!disposed) setStatus(status)
    }
    setStatus('connecting')
    Promise.all([
      import('@shadowob/sdk/computer-browser'),
      import('@shadowob/sdk/computer-browser.css'),
    ])
      .then(async ([{ connectComputerSurface }]) => {
        if (disposed) return
        const access = await ticket(id, { mode })
        if (disposed) return
        close = connectComputerSurface({ target, mode, ticket: access, onStatus })
      })
      .catch(() => onStatus('closed'))
    return () => {
      disposed = true
      close()
    }
  }, [id, desktop, attempt])
  return (
    <div>
      <div className="mb-2 flex items-center justify-between text-xs text-text-muted" role="status">
        {t('access.' + status)}
        {status === 'closed' && (
          <Button size="sm" onClick={() => retry((n) => n + 1)}>
            {t('access.retry')}
          </Button>
        )}
      </div>
      <div
        ref={host}
        className="h-[min(55vh,560px)] min-h-64 overflow-hidden rounded-lg bg-black p-2"
      />
    </div>
  )
}

type Entry = { name: string; folder: boolean; bytes: number }
type Reply = {
  revision?: number
  reload?: boolean
  conflicts?: string[]
  items?: Entry[]
  error?: boolean
  data?: string
}
function download(data: Blob, name: string) {
  const link = document.createElement('a')
  link.download = name
  link.href = URL.createObjectURL(data)
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 30000)
}
function Files({
  item,
  refresh,
}: {
  item: ShadowManagedComputer
  refresh: () => Promise<unknown>
}) {
  const { t } = useTranslation()
  const [dir, setDir] = useState('')
  const [entries, setEntries] = useState<Entry[]>([])
  const [folder, setFolder] = useState('')
  const [busy, setBusy] = useState(true)
  const [message, setMessage] = useState('')
  const [remove, setRemove] = useState('')
  const [version, update] = useState(0)
  const socket = useRef<WebSocket | null>(null)
  const reply = useRef<((response: Reply) => void) | null>(null)
  useEffect(() => {
    let disposed = false
    setBusy(true)
    setMessage('')
    setRemove('')
    const fail = () => {
      if (!disposed) {
        reply.current?.({ error: true })
        setBusy(false)
        setMessage('failed')
      }
    }
    ticket(item.id, { mode: 'files' })
      .then(({ url, protocol }) => {
        if (disposed) return
        const ws = new WebSocket(url, ['binary', protocol])
        socket.current = ws
        ws.onclose = fail
        ws.onopen = () => ws.send(JSON.stringify({ op: 'list', path: dir }))
        ws.onmessage = (e) => {
          try {
            const response = JSON.parse(e.data) as Reply
            if (reply.current) {
              const cb = reply.current
              reply.current = null
              cb(response)
              return
            }
            if (!Array.isArray(response.items)) throw Error()
            setEntries(
              response.items.sort(
                (a, b) => Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name),
              ),
            )
            setBusy(false)
          } catch {
            fail()
          }
        }
      })
      .catch(fail)
    return () => {
      disposed = true
      reply.current = null
      socket.current?.close()
      socket.current = null
    }
  }, [dir, version, item.id])
  const full = (name: string) => (dir ? dir + '/' + name : name)
  async function run(op: string, name: string, file?: File) {
    if (busy) return
    setMessage('')
    setBusy(true)
    setRemove('')
    try {
      function request(payload: object) {
        return new Promise<Reply>((resolve, reject) => {
          const ws = socket.current
          if (!ws || ws.readyState !== WebSocket.OPEN) return reject(Error())
          reply.current = resolve
          ws.send(JSON.stringify(payload))
        })
      }
      if (file && file.size > 268435456) {
        setMessage('tooLarge')
        return
      }
      if (
        (file && file.size > 1048576) ||
        (op === 'read' && entries.some((e) => e.name === name && e.bytes > 1048576))
      ) {
        const saved = await request({ op: 'sync' })
        if (saved.error || !saved.revision || saved.reload || saved.conflicts?.length) throw Error()
        if (file) {
          await uploadFile(item.workspace.workspaceId, saved.revision, full(name), file)
          const receipt = await request({ op: 'sync' })
          if (receipt.error || receipt.reload || receipt.conflicts?.length) throw Error()
          update((v) => v + 1)
        } else await downloadFile(item.workspace.workspaceId, saved.revision, full(name))
        await refresh()
        return
      }
      let data: string | undefined
      if (file) {
        const bytes = new Uint8Array(await file.arrayBuffer())
        let raw = ''
        for (let offset = 0; offset < bytes.length; offset += 8192)
          raw += String.fromCharCode(...bytes.subarray(offset, offset + 8192))
        data = btoa(raw)
      }
      const response = await request({ op, path: full(name), data })
      if (response.error) throw Error()
      if (op === 'sync') {
        if (!response.revision) throw Error()
        await refresh()
        setMessage(response.conflicts?.length ? 'conflict' : response.reload ? 'reload' : 'saved')
        return
      }
      if (response.data !== undefined) {
        const blob = new Blob([Uint8Array.from(atob(response.data), (s) => s.charCodeAt(0))], {
          type: 'application/octet-stream',
        })
        download(blob, name)
      } else {
        setFolder('')
        update((v) => v + 1)
      }
    } catch {
      setMessage('failed')
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="glass"
          disabled={busy || !dir}
          onClick={() => setDir(dir.split('/').slice(0, -1).join('/'))}
        >
          ↑
        </Button>
        <code className="flex-1 break-all">/work/{dir}</code>
        <Button size="sm" disabled={busy} onClick={() => run('sync', '')}>
          {t('access.sync')}
        </Button>
        <Button size="sm" variant="glass" onClick={() => update((v) => v + 1)}>
          {t('computers.refresh')}
        </Button>
      </div>
      <div className="flex flex-wrap gap-2">
        <Input
          className="max-w-56"
          value={folder}
          placeholder={t('access.folder')}
          onChange={(e) => setFolder(e.target.value)}
        />
        <Button
          size="sm"
          disabled={busy || !folder || folder.includes('/')}
          onClick={() => run('mkdir', folder)}
        >
          {t('common.create')}
        </Button>
        <label className="cursor-pointer rounded-md border border-white/15 px-3 py-1">
          {t('access.upload')}
          <input
            type="file"
            disabled={busy}
            className="sr-only"
            onChange={(e) => {
              const file = e.target.files?.[0]
              if (file) void run('write', file.name, file)
              e.target.value = ''
            }}
          />
        </label>
      </div>
      {message && <p role="status">{t('access.' + message)}</p>}
      <div className="max-h-80 divide-y divide-white/10 overflow-auto">
        {!entries.length && !busy && <p className="py-3 text-text-muted">{t('access.empty')}</p>}
        {entries.map((entry) => (
          <div key={entry.name} className="flex flex-wrap items-center gap-3 py-2">
            <button
              type="button"
              className="flex-1 break-all text-left font-mono"
              disabled={busy}
              onClick={() => (entry.folder ? setDir(full(entry.name)) : run('read', entry.name))}
            >
              {entry.name}
              {entry.folder ? '/' : ''}
            </button>
            {!entry.folder && (
              <>
                <span className="text-xs text-text-muted">{entry.bytes} B</span>
                <Button
                  size="sm"
                  variant="glass"
                  disabled={busy}
                  onClick={() => run('read', entry.name)}
                >
                  {t('access.download')}
                </Button>
              </>
            )}
            <Button
              size="sm"
              variant="glass"
              disabled={busy}
              onClick={() =>
                remove === entry.name ? run('delete', entry.name) : setRemove(entry.name)
              }
            >
              {t(remove === entry.name ? 'access.confirmDelete' : 'access.delete')}
            </Button>
          </div>
        ))}
      </div>
    </div>
  )
}

function Preview({ id }: { id: string }) {
  const { t } = useTranslation()
  const [port, setPort] = useState('8080')
  const [html, setHtml] = useState<string | null>(null)
  const [status, setStatus] = useState('')
  const socket = useRef<WebSocket | null>(null)
  const request = useRef(0)
  useEffect(
    () => () => {
      request.current++
      socket.current?.close()
    },
    [],
  )
  const valid =
    /^\d+$/.test(port) && Number(port) >= 1024 && Number(port) <= 65535 && Number(port) !== 5900
  async function open() {
    const n = ++request.current
    socket.current?.close()
    setHtml(null)
    setStatus('connecting')
    try {
      const { url, protocol } = await ticket(id, { mode: 'preview', port: Number(port) })
      if (n !== request.current) return
      const ws = new WebSocket(url, ['binary', protocol])
      socket.current = ws
      let loaded = false
      ws.onmessage = (e) => {
        if (n !== request.current) return
        try {
          const result = JSON.parse(e.data)
          if (typeof result.html !== 'string') return
          loaded = true
          setHtml(result.html)
          setStatus('')
        } finally {
          ws.close()
        }
      }
      ws.onclose = () => {
        if (!loaded && request.current === n) setStatus('failed')
      }
    } catch {
      if (n === request.current) setStatus('failed')
    }
  }
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <label>{t('access.port')}</label>
        <Input
          className="max-w-32"
          aria-label={t('access.port')}
          value={port}
          onChange={(e) => setPort(e.target.value)}
        />
        <Button size="sm" disabled={!valid} onClick={open}>
          {t('access.preview')}
        </Button>
      </div>
      {status && <p role="status">{t('access.' + status)}</p>}
      {html !== null && (
        <iframe
          title={t('access.preview')}
          sandbox=""
          referrerPolicy="no-referrer"
          className="h-80 w-full rounded-lg bg-white"
          srcDoc={`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">${html}`}
        />
      )}
      <p className="text-text-muted">{t('access.forward')}</p>
      {valid && (
        <pre className="select-all overflow-x-auto rounded-md bg-bg-deep p-3 text-xs">
          pnpm --filter @shadowob/server cloud:forward {id} {Number(port)} {Number(port)}
        </pre>
      )}
    </div>
  )
}

export default function ComputerAccess({
  item,
  refresh,
}: {
  item: ShadowManagedComputer
  refresh: () => Promise<unknown>
}) {
  const { t } = useTranslation()
  const [tab, setTab] = useState('terminal')
  return (
    <div className="min-w-0 space-y-3">
      {!item.runtime && <p className="text-xs text-text-muted">{t('access.note')}</p>}
      <div className="flex flex-wrap gap-2">
        {['terminal', 'files', 'preview', 'desktop'].map((name) => (
          <Button
            size="sm"
            variant={tab === name ? 'outline' : 'ghost'}
            key={name}
            onClick={() => setTab(name)}
          >
            {t('access.' + name)}
          </Button>
        ))}
      </div>
      <div hidden={tab !== 'terminal'}>
        <Surface id={item.id} desktop={false} />
      </div>
      {tab === 'files' && <Files item={item} refresh={refresh} />}
      {tab === 'desktop' && <Surface id={item.id} desktop />}
      {tab === 'preview' && <Preview id={item.id} />}
    </div>
  )
}
