import type {
  ShadowAppLogs,
  ShadowComputerAction,
  ShadowComputerControl,
  ShadowComputerControlInput,
  ShadowManagedComputer,
  ShadowSandboxLogs,
  ShadowSandboxWorkspace,
} from '@shadowob/sdk'
import { Button, Input } from '@shadowob/ui'
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query'
import {
  Bot,
  Boxes,
  Cloud,
  FileBox,
  Globe2,
  Menu,
  Play,
  Plus,
  RefreshCw,
  SquareTerminal,
} from 'lucide-react'
import { lazy, Suspense, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError, fetchApi } from '../../lib/api'
import { useAuthStore } from '../../stores/auth.store'
import { useUIStore } from '../../stores/ui.store'

import { AppDomain, AppVariables, type VariablePatch } from './app-settings'
import { ApplicationSessions } from './application-sessions'
import { ProjectAgent } from './project-agent'
import { ProjectStarters } from './project-starters'
import { WorkspaceFiles } from './workspace-files'

const ComputerAccess = lazy(() => import('./computer-access'))
const path = '/api/cloud/computers'
type ComputerPage = ShadowComputerControl & { next?: string | null }
type WorkspacePage = { items: ShadowSandboxWorkspace[]; next: string | null }

function pageUrl(route: string, cursor: string | null) {
  return route + '?limit=30' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '')
}

function LoadMore({
  query,
}: {
  query: {
    hasNextPage: boolean
    isFetching: boolean
    isFetchNextPageError: boolean
    fetchNextPage: () => Promise<unknown>
  }
}) {
  const { t } = useTranslation()
  if (!query.hasNextPage) return null
  return (
    <Button
      type="button"
      variant="glass"
      size="sm"
      className="shrink-0"
      disabled={query.isFetching}
      onClick={() => void query.fetchNextPage()}
    >
      {t(
        query.isFetching
          ? 'common.loading'
          : query.isFetchNextPageError
            ? 'common.retry'
            : 'common.loadMore',
      )}
    </Button>
  )
}

const field =
  'min-w-0 rounded-lg border border-white/10 bg-bg-deep px-3 py-2 text-sm text-text-primary'
function change(url: string, data: object, method = 'POST', key: string = crypto.randomUUID()) {
  return fetchApi(url, {
    method,
    headers: { 'Idempotency-Key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  })
}
function message(error: unknown) {
  return error instanceof ApiError && error.status === 403
    ? 'control.disabled'
    : error instanceof ApiError && error.status === 409
      ? 'control.conflict'
      : 'control.error'
}
export function ComputerControl({
  project,
  initialAgent,
  studio,
  onClearStudio,
  onSelect,
}: {
  project?: string
  initialAgent?: boolean
  studio?: string
  onClearStudio?: (id: string) => void
  onSelect?: (id: string) => void
} = {}) {
  const { t } = useTranslation()
  const userId = useAuthStore((s) => s.user?.id)
  const [choose, select] = useState<string>()
  const [creating, setCreating] = useState(false)
  const view = useInfiniteQuery({
    queryKey: ['computer-control', userId],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => fetchApi<ComputerPage>(pageUrl(path, pageParam)),
    getNextPageParam: (page) => page.next,
    retry: false,
    refetchInterval: (q) =>
      q.state.error
        ? false
        : q.state.data?.pages.some((page) =>
              page.computers.some(
                (c) =>
                  c.runtime?.ready ||
                  [c.runtime?.status, c.hosting?.status, ...c.jobs.map((j) => j.status)].some(
                    (status) =>
                      status &&
                      ['starting', 'queued', 'draining', 'recovering', 'running'].includes(status),
                  ) ||
                  (c.app && c.app.active?.generation !== c.appGeneration && !c.app.failed),
              ),
            )
          ? 1200
          : 8000,
  })
  const data = view.data?.pages[0] && {
    ...view.data.pages[0],
    computers: view.data.pages.flatMap((page) => page.computers),
  }
  const importing = !!data && (creating || !data.computers.length)
  const list = useInfiniteQuery({
    queryKey: ['computer-import', userId],
    enabled: importing,
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) => {
      const page = await fetchApi<WorkspacePage | ShadowSandboxWorkspace[]>(
        pageUrl('/api/cloud/sandbox-workspaces', pageParam),
      )
      return Array.isArray(page) ? { items: page, next: null } : page
    },
    getNextPageParam: (page) => page.next,
    retry: false,
  })
  const selected = project ?? choose
  const match = data?.computers.find((c) => c.id === selected)
  const locating = !creating && !!selected && !match && view.hasNextPage
  const current = match ?? data?.computers[0]
  const workspaces = list.data?.pages.flatMap((page) => page.items) ?? []
  // Both lists are sorted by workspace ID. Don't offer imports beyond the
  // loaded range of machines until their current bindings have been checked.
  const boundary = view.hasNextPage ? data?.computers.at(-1)?.workspace.workspaceId : undefined
  const checkImports = importing && !!boundary && (workspaces.at(-1)?.workspaceId ?? '') > boundary
  const linked = new Set(data?.computers.map((c) => c.workspace.workspaceId))
  const { isFetching, error, fetchNextPage } = view
  useEffect(() => {
    if ((locating || checkImports) && !isFetching && !error) void fetchNextPage()
  }, [locating, checkImports, isFetching, error, fetchNextPage])
  const moreError =
    view.isFetchNextPageError && !(view.error instanceof ApiError && view.error.status === 403)
  const chooseProject = (id: string) => {
    if (onSelect) onSelect(id)
    else select(id)
    setCreating(false)
  }
  const create = useMutation({
    mutationFn: ({ input, key }: { input: ShadowComputerControlInput; key: string }) =>
      change(path, input, 'POST', key) as Promise<{ id: string }>,
    onSuccess: async (result) => {
      await view.refetch()
      chooseProject(result.id)
    },
  })
  const refresh = async () => {
    await view.refetch()
    if (creating || !current) await list.refetch()
  }
  const newProject = !current || creating
  return (
    <main className="h-full min-w-0 overflow-y-auto rounded-2xl border border-text-muted/15 bg-bg-primary/95 p-4 text-sm text-text-primary shadow-xl backdrop-blur-2xl sm:p-8">
      <div className="mx-auto max-w-6xl space-y-5">
        <header className="flex flex-wrap items-center gap-3">
          <Cloud className="hidden text-primary md:block" size={23} />
          <button
            type="button"
            className="flex h-9 w-9 items-center justify-center rounded-lg text-primary hover:bg-primary/10 md:hidden"
            aria-label={t('server.openServer')}
            onClick={() => useUIStore.getState().openMobileServerSidebar()}
          >
            <Menu size={18} />
          </button>
          <h1 className="flex-1 text-xl font-bold tracking-tight">{t('studioCloud.title')}</h1>
          {current && !newProject && (
            <Button
              size="sm"
              onClick={() => {
                create.reset()
                setCreating(true)
              }}
            >
              <Plus size={16} />
              {t('studioCloud.create')}
            </Button>
          )}
          <Button variant="glass" size="sm" aria-label={t('computers.refresh')} onClick={refresh}>
            <RefreshCw size={15} />
          </Button>
        </header>
        {view.isPending || (locating && !view.error) ? (
          t('common.loading')
        ) : view.error && (!moreError || locating) ? (
          <>
            <p role="alert">{t(message(view.error))}</p>
            {moreError && <LoadMore query={view} />}
          </>
        ) : (
          data && (
            <>
              {moreError && <p role="alert">{t(message(view.error))}</p>}
              {newProject ? (
                <>
                  <ProjectStarters
                    canLaunch={data.canLaunch}
                    pending={create.isPending}
                    submit={(input, key) => create.mutate({ input, key })}
                    available={workspaces.filter(
                      (w) => (!boundary || w.workspaceId <= boundary) && !linked.has(w.workspaceId),
                    )}
                    onCancel={current ? () => setCreating(false) : undefined}
                  />
                  {checkImports ? <LoadMore query={view} /> : <LoadMore query={list} />}
                  {(create.error || list.error) && (
                    <p role="alert">{t(message(create.error || list.error))}</p>
                  )}
                </>
              ) : (
                current && (
                  <>
                    {(data.computers.length > 1 || view.hasNextPage) && (
                      <nav
                        aria-label={t('studioCloud.switch')}
                        className="flex gap-2 overflow-x-auto pb-1"
                      >
                        {data.computers.map((c) => (
                          <button
                            key={c.id}
                            type="button"
                            aria-pressed={current.id === c.id}
                            onClick={() => chooseProject(c.id)}
                            className={
                              'inline-flex max-w-56 shrink-0 items-center gap-2 rounded-lg border px-3 py-2 ' +
                              (current.id === c.id
                                ? 'border-primary/50 bg-primary/10 text-primary'
                                : 'border-text-muted/20 text-text-muted')
                            }
                          >
                            <span
                              className={
                                'size-2 shrink-0 rounded-full ' +
                                (c.runtime?.ready ? 'bg-emerald-500' : 'bg-text-muted/50')
                              }
                            />
                            <span className="truncate">{c.workspace.name}</span>
                          </button>
                        ))}
                        <LoadMore query={view} />
                      </nav>
                    )}
                    <Resource
                      key={current.id}
                      initialAgent={initialAgent && (!project || current.id === project)}
                      studio={studio}
                      onClearStudio={onClearStudio}
                      item={current}
                      data={data}
                      refresh={refresh}
                    />
                  </>
                )
              )}
              <footer className="flex flex-wrap items-center gap-2 border-t border-text-muted/15 py-4 pl-11 text-xs text-text-muted sm:pl-0">
                {t('control.storage')}
                <progress
                  className="h-1.5 max-w-44 flex-1 accent-primary"
                  value={data.usage.bytes}
                  max={data.usage.quota}
                />
                {t('control.bytes', {
                  used: data.usage.bytes.toLocaleString(),
                  quota: data.usage.quota.toLocaleString(),
                })}
              </footer>
            </>
          )
        )}
      </div>
    </main>
  )
}

function Resource({
  item,
  initialAgent,
  studio,
  onClearStudio,
  data,
  refresh,
}: {
  item: ShadowManagedComputer
  initialAgent?: boolean
  studio?: string
  onClearStudio?: (id: string) => void
  data: ShadowComputerControl
  refresh: () => Promise<unknown>
}) {
  const { t } = useTranslation()
  const { workspace: w, hosting: h } = item
  const machine = item.runtime
  const primary = machine ?? (item.agentEnabled ? null : h)
  const native = item.agentEnabled || (!h && data.canAgent)
  const [tab, setTab] = useState(initialAgent && data.canHost ? 'agent' : 'machine')
  const [access, setAccess] = useState(!!machine)
  const canManage =
    data.canLaunch && !machine && (!h || item.agentEnabled || h.status === 'stopped')
  const actions = path + '/' + item.id + '/actions'
  const tabs = [
    ['machine', SquareTerminal, true],
    ['history', FileBox, true],
    ['sandbox', Boxes, true],
    ['agent', Bot, data.canHost],
    ['publish', Globe2, data.canPublish || !!item.app],
  ] as const
  const [entry, setEntry] = useState(item.app?.entry ?? '')
  const [variables, setVariables] = useState<VariablePatch>({})
  const [publish, setPublish] = useState<number | null>(null)
  const [outputs, setOutputs] = useState('')
  const paths = outputs
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean)
  const [input, setInput] = useState('')
  const [task, setTask] = useState('node')
  const [release, setRelease] = useState('')
  const [showAppLogs, setAppLogs] = useState(false)
  const [rollback, setRollback] = useState('')
  const appLogs = useQuery({
    queryKey: ['computer-app-logs', item.id, item.appGeneration],
    queryFn: () => fetchApi<ShadowAppLogs>(path + '/' + item.id + '/app/logs'),
    enabled: showAppLogs && !!item.app,
    retry: false,
    refetchInterval: 5000,
    gcTime: 0,
  })
  const [logId, setLog] = useState('')
  const logs = useQuery({
    queryKey: ['computer-logs', item.id, logId],
    queryFn: () => fetchApi<ShadowSandboxLogs>('/api/cloud/sandbox-jobs/' + logId + '/logs'),
    enabled: !!logId,
    retry: false,
  })
  const mutation = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onSettled: async () => {
      await refresh()
    },
  })
  const busy = mutation.isPending
  const releaseId = release || data.releases[0]
  return (
    <article className="min-w-0 space-y-5">
      <header className="flex flex-wrap items-center gap-3">
        <h2 className="min-w-0 break-all text-2xl font-bold tracking-tight">{w.name}</h2>
        <span className="text-text-muted">
          {t('control.workspace')} · v{w.revision}
        </span>
        {primary && (
          <span
            role="status"
            className="flex items-center gap-2 rounded-md bg-bg-secondary px-2 py-1 text-xs"
          >
            <span
              className={
                'size-2 rounded-full ' + (primary.ready ? 'bg-emerald-500' : 'bg-text-muted/60')
              }
            />
            {t(
              'control.' +
                (machine
                  ? machine.desired === 'sleeping' && machine.status === 'stopped'
                    ? 'asleep'
                    : machine.status
                  : h?.sleeping && h.desired === 'stopped'
                    ? 'asleep'
                    : h?.placement),
            )}
          </span>
        )}
        {item.app?.ready && (
          <a
            href={'https://' + item.app.domain}
            className="ml-auto flex min-w-0 items-center gap-1 text-primary hover:underline"
            target="_blank"
            rel="noopener noreferrer"
          >
            <Globe2 size={14} />
            <span className="truncate">{item.app.domain}</span>
          </a>
        )}
      </header>
      <nav
        className="flex flex-wrap gap-1 border-b border-text-muted/20"
        aria-label={t('studioCloud.tools')}
      >
        {tabs.map(
          ([name, Icon, visible]) =>
            visible && (
              <button
                type="button"
                key={name}
                aria-pressed={tab === name}
                onClick={() => setTab(name)}
                className={
                  'inline-flex shrink-0 items-center gap-1 border-b-2 px-1.5 py-2 text-xs font-medium sm:gap-2 sm:px-3 sm:py-3 sm:text-sm ' +
                  (tab === name
                    ? 'border-primary text-primary'
                    : 'border-transparent text-text-muted hover:text-text-primary')
                }
              >
                <Icon size={16} />
                {t('studioCloud.' + name)}
                {name === 'agent' && h?.ready && (
                  <span className="size-1.5 rounded-full bg-emerald-500" />
                )}
              </button>
            ),
        )}
      </nav>
      {(studio || (tab === 'agent' && native)) && (
        <ApplicationSessions
          item={item}
          challenge={studio}
          enabled={!!native && data.canAgent}
          onClose={() => onClearStudio?.(item.id)}
        />
      )}
      {tab === 'history' && (
        <>
          <p className="select-all break-all font-mono text-xs text-text-muted">{w.workspaceId}</p>
          <WorkspaceFiles workspace={w} refresh={refresh} expanded />
        </>
      )}
      {tab === 'agent' && data.canHost && (
        <section className="space-y-3">
          {native && <ProjectAgent item={item} enabled={data.canAgent} refresh={refresh} />}
          {(!native || h) && <h3 className="font-semibold">{t('control.host')}</h3>}
          {h ? (
            <>
              <p className="select-all break-all font-mono text-xs text-text-muted">{h.id}</p>
              <p>
                {h.releaseId} ·{' '}
                {t('control.' + (h.sleeping && h.desired === 'stopped' ? 'asleep' : h.placement))} ·{' '}
                {t('control.' + (h.ready ? 'ready' : h.status === 'ready' ? 'stale' : h.status))}
              </p>
              <p className="text-text-muted">
                {t('control.capacity', {
                  free: h.available,
                  total: h.eligible,
                  seed: h.seedRevision,
                })}{' '}
                {h.checkpoint && t('control.checkpoint', { version: h.checkpoint.revision })}
              </p>
            </>
          ) : native ? null : releaseId ? (
            <div className="flex flex-wrap gap-2">
              <select
                aria-label={t('control.host')}
                className={field}
                value={releaseId}
                onChange={(e) => setRelease(e.target.value)}
              >
                {data.releases.map((r) => (
                  <option key={r}>{r}</option>
                ))}
              </select>
              <Button
                size="sm"
                disabled={busy}
                onClick={() =>
                  mutation.mutate(() =>
                    change(
                      path + '/' + item.id + '/hosting',
                      { releaseId, revision: w.revision },
                      'PUT',
                    ),
                  )
                }
              >
                {t('control.provision', { version: w.revision })}
              </Button>
            </div>
          ) : (
            <p>{t('control.noRelease')}</p>
          )}
          {(machine || item.agentEnabled) && h && (
            <RuntimeControls
              key={h.generation}
              agent
              item={item}
              busy={busy}
              submit={(input) =>
                mutation.mutate(() => change(path + '/' + item.id + '/agent/actions', input))
              }
            />
          )}
        </section>
      )}
      <div hidden={tab !== 'machine'} className="space-y-4">
        {!primary && (
          <p className="text-text-muted">
            {t(canManage ? 'studioCloud.connectHint' : 'studioCloud.storageOnly')}
          </p>
        )}
        {canManage && (
          <Button
            disabled={busy}
            onClick={() =>
              mutation.mutate(async () => {
                await change(path + '/' + item.id + '/runtime', {}, 'PUT')
                setAccess(true)
              })
            }
          >
            <Play size={16} />
            {t('studioCloud.launch')}
          </Button>
        )}
        {machine?.issue && <p role="alert">{t('studioCloud.' + machine.issue)}</p>}
        {(machine || data.canHost || !h) && (
          <RuntimeControls
            key={primary?.generation ?? 0}
            item={item}
            busy={busy}
            submit={(input) =>
              mutation.mutate(async () => {
                await change(actions, input)
                if (['wake', 'start', 'restart'].includes(input.action)) setAccess(true)
              })
            }
          />
        )}
        {data.canAccess && primary?.desired === 'running' && (
          <section className="space-y-3">
            {primary.ready && (
              <Button
                size="sm"
                variant="ghost"
                className="sm:float-right"
                onClick={() => setAccess(!access)}
              >
                {t(access ? 'access.disconnect' : 'access.open')}
              </Button>
            )}
            {access && primary.ready && (
              <Suspense fallback={t('common.loading')}>
                <ComputerAccess key={primary.generation} item={item} refresh={refresh} />
              </Suspense>
            )}
          </section>
        )}
        {machine?.lastSyncAt && (
          <p className="text-xs text-text-muted">
            {t('studioCloud.synced', { time: new Date(machine.lastSyncAt).toLocaleTimeString() })}
          </p>
        )}
      </div>
      {tab === 'publish' && (data.canPublish || item.app) && (
        <section className="space-y-3 border-t border-white/10 pt-3">
          <h3 className="font-semibold">{t('hosted.title')}</h3>
          {item.app && (
            <div className="flex flex-wrap items-center gap-2">
              <a
                className="break-all underline"
                target="_blank"
                rel="noopener noreferrer"
                href={'https://' + item.app.domain}
              >
                {item.app.domain}
              </a>
              <span>
                {item.app.ready && item.app.active && (
                  <>
                    {t('hosted.live')} v{item.app.active.revision} · #{
                      item.app.active.generation
                    }{' '}
                  </>
                )}
                {(!item.app.ready || item.app.active?.generation !== item.appGeneration) && (
                  <>
                    {t(item.app.failed ? 'hosted.failed' : 'hosted.pending')} v{item.app.revision} ·
                    #{item.appGeneration}
                  </>
                )}
              </span>
              <Button
                size="sm"
                variant="glass"
                disabled={busy}
                onClick={() =>
                  mutation.mutate(() =>
                    change(
                      path + '/' + item.id + '/app',
                      { generation: item.appGeneration },
                      'DELETE',
                    ),
                  )
                }
              >
                {t('hosted.remove')}
              </Button>
            </div>
          )}
          {item.app && (
            <>
              {data.canPublish &&
                [item.app.active, ...item.app.history].map((r) => {
                  if (!r || r.generation === item.appGeneration) return null
                  const key = item.appGeneration + '-' + r.generation
                  return (
                    <div key={key} className="flex flex-wrap items-center gap-2 text-sm">
                      <span>
                        #{r.generation} · v{r.revision} · {r.entry}
                      </span>
                      <Button
                        size="sm"
                        variant="glass"
                        disabled={busy}
                        onClick={() => {
                          if (rollback !== key) {
                            setRollback(key)
                            return
                          }
                          setRollback('')
                          mutation.mutate(() =>
                            change(path + '/' + item.id + '/app', {
                              generation: item.appGeneration,
                              rollbackTo: r.generation,
                            }),
                          )
                        }}
                      >
                        {t(rollback === key ? 'hosted.confirmRollback' : 'hosted.rollback')}
                      </Button>
                    </div>
                  )
                })}
              <Button
                size="sm"
                variant="glass"
                aria-expanded={showAppLogs}
                onClick={() => setAppLogs(!showAppLogs)}
              >
                {t('hosted.logs')}
              </Button>
              {showAppLogs && (
                <div role="log" className="max-h-72 overflow-auto rounded bg-bg-deep p-2 text-xs">
                  {appLogs.error
                    ? t(message(appLogs.error))
                    : appLogs.data?.logs.length
                      ? appLogs.data.logs.map((log) => (
                          <pre className="whitespace-pre-wrap break-all" key={log.generation}>
                            #{log.generation} · {new Date(log.updatedAt).toLocaleString()}
                            {'\n'}
                            {log.output}
                          </pre>
                        ))
                      : t('hosted.empty')}
                </div>
              )}
            </>
          )}
          {data.canPublish && (
            <>
              {item.app && <AppDomain item={item} refresh={refresh} />}
              <AppVariables
                keys={item.app?.envKeys ?? []}
                changes={variables}
                change={(vars) => {
                  setVariables(vars)
                  setPublish(null)
                }}
              />
              <p className="text-xs text-text-muted">
                {t('hosted.note')} {t('appSetup.entry')}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  className="max-w-64"
                  value={entry}
                  aria-label={t('hosted.entry')}
                  placeholder={t('studioCloud.detect')}
                  onChange={(e) => {
                    setEntry(e.target.value)
                    setPublish(null)
                  }}
                />
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    if (publish !== w.revision) {
                      setPublish(w.revision)
                      return
                    }
                    setPublish(null)
                    mutation.mutate(() =>
                      change(
                        path + '/' + item.id + '/app',
                        {
                          generation: item.appGeneration,
                          revision: w.revision,
                          entry: entry.trim() || 'auto',
                          env: Object.keys(variables).length ? variables : undefined,
                        },
                        'PUT',
                      ).then(() => setVariables({})),
                    )
                  }}
                >
                  {t(publish === w.revision ? 'hosted.confirm' : 'hosted.publish', {
                    version: w.revision,
                  })}
                </Button>
                {publish === w.revision && (
                  <Button variant="glass" size="sm" onClick={() => setPublish(null)}>
                    {t('common.cancel')}
                  </Button>
                )}
              </div>
            </>
          )}
        </section>
      )}
      {tab === 'sandbox' && (
        <section className="space-y-3">
          <h3 className="font-semibold">{t('control.jobs')}</h3>
          {data.canRunCode && (
            <>
              <textarea
                className={field + ' w-full font-mono'}
                rows={3}
                placeholder={t('control.input')}
                value={input}
                onChange={(e) => setInput(e.target.value)}
              />
              <Input
                value={outputs}
                onChange={(e) => setOutputs(e.target.value)}
                placeholder={t('hosted.outputs')}
              />
              <div className="flex items-center gap-2">
                <select
                  className={field}
                  value={task}
                  aria-label={t('control.jobs')}
                  onChange={(e) => setTask(e.target.value)}
                >
                  <option value="node">{t('studioCloud.node')}</option>
                  <option value="python">{t('studioCloud.python')}</option>
                </select>
                <Button
                  size="sm"
                  disabled={busy || !input.trim() || paths.length > 8}
                  onClick={() =>
                    mutation.mutate(() =>
                      change('/api/cloud/sandbox-jobs', {
                        task,
                        input,
                        workspace: {
                          workspaceId: w.workspaceId,
                          revision: w.revision,
                          writeBack: paths.length > 0,
                        },
                        ...(paths.length ? { outputs: paths } : {}),
                      }),
                    )
                  }
                >
                  <Play size={14} />
                  {t('control.run')}
                </Button>
              </div>
            </>
          )}
          {item.jobs.map((job) => (
            <div key={job.id}>
              <div className="flex flex-wrap items-center gap-3">
                <span className="flex-1">
                  {job.task === 'node' ? 'Node.js' : 'Python'} · v{job.workspace?.revision} ·{' '}
                  {t('control.' + job.status)}{' '}
                  {job.writeStatus &&
                    t(job.writeStatus === 'saved' ? 'hosted.written' : 'hosted.notWritten')}
                </span>
                {['running', 'queued'].includes(job.status) ? (
                  <Button
                    size="sm"
                    disabled={busy}
                    variant="glass"
                    onClick={() =>
                      mutation.mutate(() =>
                        change('/api/cloud/sandbox-jobs/' + job.id + '/cancel', {}),
                      )
                    }
                  >
                    {t('common.cancel')}
                  </Button>
                ) : (
                  <Button
                    variant="glass"
                    size="sm"
                    onClick={() => setLog(logId === job.id ? '' : job.id)}
                  >
                    {t('control.logs')}
                  </Button>
                )}
              </div>
              {logId === job.id && (
                <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-all bg-bg-deep p-3">
                  {logs.data
                    ? [logs.data.stdout, logs.data.stderr].join('\n')
                    : t(logs.error ? 'control.noLogs' : 'common.loading')}
                </pre>
              )}
            </div>
          ))}
        </section>
      )}
      {mutation.error && <p role="alert">{t(message(mutation.error))}</p>}
    </article>
  )
}

function RuntimeControls({
  agent = false,
  item,
  busy,
  submit,
}: {
  item: ShadowManagedComputer
  agent?: boolean
  busy: boolean
  submit: (input: ShadowComputerAction) => void
}) {
  const { t } = useTranslation()
  const machine = agent ? null : item.runtime
  const h = machine ?? (agent || !item.agentEnabled ? item.hosting : null)
  const sleeping = machine ? machine.desired === 'sleeping' : !!item.hosting?.sleeping
  const generation = h?.generation ?? item.hosting?.generation ?? 0
  const [confirm, setConfirm] = useState(false)
  const [edit, setEdit] = useState(false)
  const offline =
    !h ||
    (h.status === 'stopped' &&
      (machine
        ? h.desired !== 'running'
        : !item.hosting?.leaseExpiresAt && h.desired === 'stopped'))
  const active = item.jobs.some((job) => ['queued', 'running'].includes(job.status))
  const spec = h?.spec
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-text-muted/15 bg-bg-secondary px-4 py-3">
      {spec && (
        <p className="text-text-muted">
          {t('control.spec', { ...spec })} ·{' '}
          {spec.idleMinutes
            ? t('control.timeout', { minutes: spec.idleMinutes })
            : t('control.always')}
        </p>
      )}
      {edit && spec ? (
        <form
          className="w-full space-y-3"
          onSubmit={(event) => {
            event.preventDefault()
            const form = new FormData(event.currentTarget)
            submit({
              action: 'resize',
              generation,
              spec: {
                cpu: Number(form.get('cpu')),
                memoryMiB: Number(form.get('memoryMiB')),
                diskMiB: Number(form.get('diskMiB')),
                idleMinutes: Number(form.get('idleMinutes')),
              },
            })
          }}
        >
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {(['cpu', 'memoryMiB', 'diskMiB', 'idleMinutes'] as const).map((name, i) => (
              <label key={name} className="space-y-1">
                {t('control.' + name)}
                <Input
                  type="number"
                  name={name}
                  min={[1, 1536, 512, 0][i]}
                  max={[16, 65536, 64768, 10080][i]}
                  required
                  defaultValue={spec[name]}
                />
              </label>
            ))}
          </div>
          <p className="text-text-muted">{t('control.diskNote')}</p>
          <div className="flex gap-2">
            <Button size="sm" type="submit" disabled={busy}>
              {t('common.save')}
            </Button>
            <Button variant="glass" type="button" size="sm" onClick={() => setEdit(false)}>
              {t('common.cancel')}
            </Button>
          </div>
        </form>
      ) : confirm ? (
        <div className="space-y-2">
          <p>{t('control.destroyNote')}</p>
          <div className="flex gap-2">
            <Button
              size="sm"
              disabled={busy || !offline || active}
              onClick={() => submit({ action: 'destroy', generation })}
            >
              {t('control.destroyNow')}
            </Button>
            <Button size="sm" variant="glass" onClick={() => setConfirm(false)}>
              {t('common.cancel')}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          {h && offline && (
            <>
              <Button
                size="sm"
                disabled={busy}
                onClick={() => submit({ action: sleeping ? 'wake' : 'start', generation })}
              >
                {t(sleeping ? 'control.wake' : 'control.start')}
              </Button>
              <Button size="sm" variant="glass" disabled={busy} onClick={() => setEdit(true)}>
                {t('control.resize')}
              </Button>
            </>
          )}
          {machine?.ready && (
            <Button
              size="sm"
              variant="glass"
              disabled={busy}
              onClick={() => submit({ action: 'restart', generation })}
            >
              {t('studioCloud.restart')}
            </Button>
          )}
          {h?.desired === 'running' && h.status !== 'draining' && (
            <Button
              size="sm"
              variant="glass"
              disabled={busy}
              onClick={() => submit({ action: 'sleep', generation })}
            >
              {t('control.sleep')}
            </Button>
          )}
          {h && !offline && h.status !== 'draining' && h.desired !== 'stopped' && (
            <Button
              size="sm"
              variant="glass"
              disabled={busy}
              onClick={() => submit({ action: 'stop', generation })}
            >
              {t('control.stop')}
            </Button>
          )}
          {!agent &&
            offline &&
            !item.app &&
            ((!machine && !item.agentEnabled) ||
              !item.hosting ||
              (item.hosting.status === 'stopped' && !item.hosting.leaseExpiresAt)) && (
              <Button
                size="sm"
                variant="glass"
                disabled={busy || active}
                onClick={() => setConfirm(true)}
              >
                {t('control.destroy')}
              </Button>
            )}
        </div>
      )}
    </div>
  )
}
