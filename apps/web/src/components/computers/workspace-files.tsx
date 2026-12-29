import type { ShadowSandboxSnapshot, ShadowSandboxWorkspace } from '@shadowob/sdk'
import { Button, Input } from '@shadowob/ui'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError, fetchApi, fetchApiResponse } from '../../lib/api'

const endpoint = (id: string) => '/api/cloud/sandbox-workspaces/' + encodeURIComponent(id)
const filePath = (id: string, revision: number, path: string) =>
  endpoint(id) + '/file?' + new URLSearchParams({ revision: String(revision), path })
export function uploadFile(id: string, revision: number, path: string, body: File) {
  return fetchApi(filePath(id, revision, path), {
    method: 'PUT',
    body,
    headers: { 'Content-Type': 'application/octet-stream' },
  })
}
export async function downloadFile(id: string, revision: number, path: string, inline?: string) {
  const data =
    inline === undefined
      ? await (await fetchApiResponse(filePath(id, revision, path))).blob()
      : new Blob([inline])
  const link = document.createElement('a')
  link.download = path.split('/').at(-1) ?? path
  link.href = URL.createObjectURL(data)
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 30000)
}
type Page = { items: ShadowSandboxWorkspace[]; next: number | null }
export function WorkspaceFiles({
  workspace: w,
  expanded = false,
  refresh,
}: {
  expanded?: boolean
  workspace: ShadowSandboxWorkspace
  refresh: () => Promise<unknown>
}) {
  const { t } = useTranslation()
  const [open, toggle] = useState(expanded)
  const [before, setBefore] = useState(0)
  const [selected, select] = useState(0)
  const [confirm, setConfirm] = useState('')
  const [folder, setFolder] = useState('')
  const id = w.workspaceId
  const root = endpoint(id)
  const history = useQuery({
    queryKey: ['workspace-history', id, w.revision, before],
    enabled: open,
    queryFn: () => fetchApi<Page>(root + '/history' + (before ? '?before=' + before : '')),
    retry: false,
  })
  const version = selected || (before ? history.data?.items[0]?.revision : undefined) || w.revision
  const snapshot = useQuery({
    queryKey: ['workspace-snapshot', id, version],
    enabled: open,
    queryFn: () => fetchApi<ShadowSandboxSnapshot>(root + '?revision=' + version),
    retry: false,
    gcTime: 0,
  })
  const mutation = useMutation({
    mutationFn: async (fn: () => Promise<unknown>) => {
      await fn()
    },
    onSettled: async () => {
      setConfirm('')
      await refresh()
    },
  })
  const busy = mutation.isPending
  const files = [...(snapshot.data?.files ?? []), ...(snapshot.data?.objects ?? [])].sort((a, b) =>
    a.name.localeCompare(b.name),
  )
  function latest() {
    setBefore(0)
    select(0)
    setConfirm('')
  }
  const restoring = version !== w.revision
  const key = version + '-' + w.revision
  return (
    <section className="space-y-2">
      {!expanded && (
        <Button
          size="sm"
          variant="glass"
          aria-expanded={open}
          onClick={() => {
            toggle(!open)
            latest()
          }}
        >
          {t('cloudFiles.title')}
        </Button>
      )}
      {open && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <select
              className="rounded border border-white/10 bg-bg-deep p-2"
              aria-label={t('cloudFiles.version')}
              value={version}
              onChange={(e) => {
                setConfirm('')
                select(Number(e.target.value))
              }}
            >
              {(history.data?.items ?? []).map((r) => (
                <option key={r.revision} value={r.revision}>
                  v{r.revision} · {new Date(r.createdAt).toLocaleString()}
                </option>
              ))}
            </select>
            {history.data?.next && (
              <Button
                size="sm"
                variant="glass"
                onClick={() => {
                  const cursor = history.data?.next
                  if (cursor) {
                    setBefore(cursor)
                    setConfirm('')
                    select(0)
                  }
                }}
              >
                {t('cloudFiles.older')}
              </Button>
            )}
            {(restoring || before > 0) && (
              <Button variant="glass" size="sm" onClick={latest}>
                {t('cloudFiles.latest')}
              </Button>
            )}
          </div>
          {restoring ? (
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-sm text-text-muted">{t('cloudFiles.warning')}</p>
              <Button
                disabled={busy || !snapshot.data}
                size="sm"
                onClick={() => {
                  if (confirm !== key) {
                    setConfirm(key)
                    return
                  }
                  mutation.mutate(async () => {
                    await fetchApi(root + '/restore', {
                      method: 'POST',
                      body: JSON.stringify({ revision: w.revision, from: version }),
                    })
                    latest()
                  })
                }}
              >
                {t(confirm === key ? 'cloudFiles.confirm' : 'cloudFiles.restore')}
              </Button>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <Input
                value={folder}
                className="max-w-64"
                onChange={(e) => setFolder(e.target.value)}
                placeholder={t('cloudFiles.destination')}
              />
              <label className="cursor-pointer rounded-md border border-white/15 px-3 py-1">
                {t('access.upload')}
                <input
                  type="file"
                  className="sr-only"
                  disabled={busy}
                  onChange={(e) => {
                    const file = e.target.files?.[0]
                    if (file)
                      mutation.mutate(() =>
                        uploadFile(
                          id,
                          w.revision,
                          folder ? folder + '/' + file.name : file.name,
                          file,
                        ),
                      )
                    e.target.value = ''
                  }}
                />
              </label>
            </div>
          )}
          <div className="max-h-56 divide-y divide-white/10 overflow-auto">
            {files.map((f) => (
              <div key={f.name} className="flex items-center justify-between gap-2 py-1">
                <button
                  type="button"
                  className="break-all text-left font-mono text-sm underline"
                  disabled={busy}
                  onClick={() =>
                    mutation.mutate(() =>
                      downloadFile(id, version, f.name, 'content' in f ? f.content : undefined),
                    )
                  }
                >
                  {f.name}
                </button>
                {!restoring && (
                  <Button
                    variant="glass"
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      const target = key + ':' + f.name
                      if (confirm !== target) {
                        setConfirm(target)
                        return
                      }
                      mutation.mutate(() =>
                        fetchApi(filePath(id, version, f.name), { method: 'DELETE' }),
                      )
                    }}
                  >
                    {t(confirm === key + ':' + f.name ? 'access.confirmDelete' : 'access.delete')}
                  </Button>
                )}
              </div>
            ))}
            {snapshot.data && !files.length && (
              <p className="text-text-muted">{t('access.empty')}</p>
            )}
          </div>
          {(history.error || snapshot.error || mutation.error) && (
            <p role="alert">
              {t(
                mutation.error instanceof ApiError && mutation.error.status === 409
                  ? 'control.conflict'
                  : 'control.error',
              )}
            </p>
          )}
        </>
      )}
    </section>
  )
}
