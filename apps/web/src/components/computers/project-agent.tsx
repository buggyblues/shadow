import type { ShadowAgentHistory, ShadowAgentTurnInput, ShadowManagedComputer } from '@shadowob/sdk'
import { Button } from '@shadowob/ui'
import { useInfiniteQuery, useMutation } from '@tanstack/react-query'
import { ArrowUp, Check, Clock3, Square, TriangleAlert } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError, fetchApi } from '../../lib/api'
import { ProjectTriggers } from './project-triggers'

export function ProjectAgent({
  item,
  refresh,
  enabled,
}: {
  item: ShadowManagedComputer
  refresh: () => Promise<unknown>
  enabled: boolean
}) {
  const { t } = useTranslation()
  const path = '/api/cloud/computers/' + item.id + '/turns'
  const [text, setText] = useState('')
  const [retry, setRetry] = useState<ShadowAgentTurnInput>()
  const list = useInfiniteQuery({
    queryKey: ['project-turns', item.id],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      fetchApi<ShadowAgentHistory>(
        path + (pageParam ? '?before=' + encodeURIComponent(pageParam) : ''),
      ),
    getNextPageParam: (page) => page.next,
    retry: false,
    refetchInterval: (q) =>
      q.state.error
        ? false
        : q.state.data?.pages[0]?.turns.some((v) =>
              ['queued', 'running', 'saving'].includes(v.status),
            )
          ? 1500
          : 8000,
    gcTime: 0,
  })
  const action = useMutation({
    mutationFn: (input: string | ShadowAgentTurnInput) =>
      fetchApi(typeof input === 'string' ? path + '/' + input + '/cancel' : path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(typeof input === 'string' ? {} : input),
      }),
    onSuccess: (_, input) => {
      if (typeof input !== 'string') {
        setText('')
        setRetry(undefined)
      }
    },
    onError: (error, input) => {
      if (typeof input !== 'string' && error instanceof ApiError && error.status === 409)
        setRetry(undefined)
    },
    onSettled: () => Promise.all([refresh(), list.refetch()]),
  })
  const turns = list.data?.pages.flatMap((p) => p.turns) ?? []
  const busy = action.isPending
  return (
    <section className="min-w-0 space-y-4">
      <form
        className="space-y-2 rounded-2xl border border-text-muted/20 bg-bg-secondary p-3"
        onSubmit={(event) => {
          event.preventDefault()
          if (!enabled || !text.trim() || busy) return
          const input = retry ?? {
            clientId: crypto.randomUUID(),
            revision: item.workspace.revision,
            text: text.trim(),
          }
          setRetry(input)
          action.mutate(input)
        }}
      >
        <textarea
          aria-label={t('projectAgent.prompt')}
          disabled={!enabled || busy}
          rows={3}
          placeholder={t('projectAgent.prompt')}
          value={text}
          maxLength={8192}
          onChange={(e) => {
            setText(e.target.value)
            setRetry(undefined)
            action.reset()
          }}
          className="block w-full resize-y bg-transparent p-2 leading-relaxed text-text-primary placeholder:text-text-muted focus-visible:outline-primary"
        />
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="min-w-0 flex-1 basis-48 text-xs text-text-muted">
            {t(enabled ? 'projectAgent.hint' : 'control.disabled', {
              version: item.workspace.revision,
            })}
          </span>
          <Button type="submit" disabled={!enabled || busy || !text.trim()} size="sm">
            <ArrowUp size={15} />
            {t('projectAgent.send')}
          </Button>
        </div>
      </form>
      <ProjectTriggers id={item.id} enabled={enabled} />
      {(action.isError || list.isError) && (
        <p role="alert" className="text-danger">
          {t(
            action.error instanceof ApiError && action.error.status === 409
              ? 'control.conflict'
              : action.error instanceof ApiError && action.error.status === 429
                ? 'projectAgent.full'
                : 'control.error',
          )}
        </p>
      )}
      <div className="space-y-3" aria-live="polite">
        {turns.map((turn) => {
          const cancellable = ['queued', 'running'].includes(turn.status)
          const Icon =
            turn.status === 'completed'
              ? Check
              : cancellable || turn.status === 'saving'
                ? Clock3
                : TriangleAlert
          return (
            <article key={turn.id} className="space-y-2 rounded-xl border border-text-muted/15 p-4">
              <header className="flex flex-wrap items-center gap-2 text-xs text-text-muted">
                <Icon size={14} />
                <strong>{t('projectAgent.' + turn.status)}</strong>
                <span>{t('projectAgent.' + turn.origin)}</span>
                <time dateTime={turn.createdAt}>{new Date(turn.createdAt).toLocaleString()}</time>
                {turn.checkpoint !== null && (
                  <span>{t('projectAgent.saved', { version: turn.checkpoint })}</span>
                )}
                {cancellable && (
                  <Button
                    className="ml-auto"
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => action.mutate(turn.id)}
                  >
                    <Square size={12} />
                    {t('projectAgent.cancel')}
                  </Button>
                )}
              </header>
              <p className="whitespace-pre-wrap break-words font-medium [overflow-wrap:anywhere]">
                {turn.input}
              </p>
              {turn.status === 'running' && turn.activity && (
                <p className="text-xs text-text-muted [overflow-wrap:anywhere]">{turn.activity}</p>
              )}
              {turn.reply && (
                <p className="whitespace-pre-wrap border-l-2 border-primary/40 pl-3 leading-relaxed [overflow-wrap:anywhere]">
                  {turn.reply}
                </p>
              )}
              {turn.status === 'interrupted' && (
                <p className="text-xs text-text-muted">{t('projectAgent.uncertain')}</p>
              )}
            </article>
          )
        })}
      </div>
      {list.hasNextPage && (
        <Button
          size="sm"
          variant="ghost"
          disabled={list.isFetchingNextPage}
          onClick={() => list.fetchNextPage()}
        >
          {t('projectAgent.older')}
        </Button>
      )}
    </section>
  )
}
