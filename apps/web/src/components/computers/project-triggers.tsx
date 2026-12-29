import type {
  ShadowAgentTrigger,
  ShadowProjectRoom,
  ShadowTriggerAction,
  ShadowTriggerInput,
  ShadowTriggerResult,
} from '@shadowob/sdk'
import { Button } from '@shadowob/ui'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowUpRight, Bot, ChevronRight, Clock3, MessagesSquare, Webhook } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { fetchApi } from '../../lib/api'
import { useAuthStore } from '../../stores/auth.store'

const root = '/api/cloud/computers'
const field =
  'rounded-lg border border-text-muted/20 bg-bg-primary px-3 py-2 text-sm text-text-primary'
const icons = { schedule: Clock3, webhook: Webhook, im: MessagesSquare }
const post = (data: object) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(data),
})
function useRooms(enabled: boolean) {
  const userId = useAuthStore((s) => s.user?.id)
  return useQuery({
    queryKey: ['project-rooms', userId],
    enabled,
    queryFn: () => fetchApi<{ rooms: ShadowProjectRoom[] }>(root + '/rooms'),
    staleTime: 30000,
    retry: false,
  })
}

export function DelegateMessage({
  channelId,
  message,
}: {
  channelId: string
  message: { id: string; content: string }
}) {
  const { t } = useTranslation()
  const rooms = useRooms(true)
  const room = rooms.data?.rooms.find((r) => r.channelId === channelId && r.active && r.computerId)
  const action = useMutation({
    mutationFn: () =>
      fetchApi(
        root + '/' + room?.computerId + '/triggers/' + room?.triggerId + '/messages',
        post({ messageId: message.id, text: message.content }),
      ),
  })
  if (!room) return null
  return (
    <aside className="mx-4 flex flex-wrap items-center gap-2 rounded-lg bg-primary/10 px-3 py-2 text-xs">
      <Bot size={16} />
      {!action.isSuccess ? (
        <Button
          size="sm"
          variant="ghost"
          disabled={action.isPending}
          onClick={() => action.mutate()}
        >
          {t('projectTriggers.delegate', { name: room.projectName })}
        </Button>
      ) : (
        <span>{t('projectTriggers.delegated')}</span>
      )}
      <a
        className="ml-auto inline-flex items-center gap-1 text-primary"
        href={'/app/computers?project=' + room.computerId + '&tab=agent'}
      >
        {t('projectTriggers.open')}
        <ArrowUpRight size={13} />
      </a>
      {action.isError && <span role="alert">{t('control.conflict')}</span>}
    </aside>
  )
}
export function ProjectTriggers({ id, enabled }: { id: string; enabled: boolean }) {
  const { t } = useTranslation()
  const query = useQueryClient()
  const path = root + '/' + id + '/triggers'
  const [expanded, expand] = useState(false)
  const [kind, choose] = useState<ShadowTriggerInput['kind']>('schedule')
  const [prompt, setPrompt] = useState('')
  const [minutes, setMinutes] = useState('60')
  const [channel, setChannel] = useState('')
  const [confirm, setConfirm] = useState('')
  const [issued, setIssued] = useState<{ id: string; secret: string }>()
  const list = useQuery({
    queryKey: ['project-triggers', id],
    queryFn: () => fetchApi<{ triggers: ShadowAgentTrigger[] }>(path),
    enabled: expanded,
    retry: false,
    refetchInterval: 15000,
  })
  const rooms = useRooms(expanded && enabled)
  const entries = list.data?.triggers ?? []
  const change = useMutation({
    mutationFn: (
      args:
        | { trigger: ShadowAgentTrigger; action: ShadowTriggerAction }
        | { input: ShadowTriggerInput },
    ) =>
      fetchApi<ShadowTriggerResult | { removed: true }>(
        'input' in args ? path : path + '/' + args.trigger.id,
        post('input' in args ? args.input : { version: args.trigger.version, action: args.action }),
      ),
    onSuccess: (result) => {
      setIssued(
        'secret' in result && result.secret
          ? { id: result.trigger.id, secret: result.secret }
          : undefined,
      )
      setConfirm('')
      setPrompt('')
      setChannel('')
    },
    onSettled: () =>
      Promise.all([list.refetch(), query.invalidateQueries({ queryKey: ['project-rooms'] })]),
    gcTime: 0,
  })
  const busy = change.isPending
  const add = () => {
    const input: ShadowTriggerInput =
      kind === 'im'
        ? { kind, channelId: channel }
        : kind === 'schedule'
          ? { kind, prompt: prompt.trim(), intervalMinutes: Number(minutes) }
          : { kind, prompt: prompt.trim() }
    change.mutate({ input })
  }
  return (
    <section className="space-y-3 rounded-xl border border-text-muted/15 p-3">
      <button
        type="button"
        className="flex w-full items-center gap-2 text-left font-medium"
        aria-expanded={expanded}
        onClick={() => expand(!expanded)}
      >
        <ChevronRight size={16} className={expanded ? 'rotate-90' : ''} />
        {t('projectTriggers.title')}
      </button>
      {expanded && (
        <>
          {issued && (
            <div className="space-y-2 rounded-lg bg-bg-deep p-3">
              <p>{t('projectTriggers.secret')}</p>
              <code className="block select-all break-all text-xs">
                {location.origin + '/api/cloud/events/' + issued.id}
              </code>
              <code className="block select-all break-all text-xs">{issued.secret}</code>
              <p className="text-xs text-text-muted">{t('projectTriggers.request')}</p>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setIssued(undefined)
                  change.reset()
                }}
              >
                {t('projectTriggers.dismiss')}
              </Button>
            </div>
          )}
          {enabled && !issued && (
            <form
              className="space-y-3"
              onSubmit={(e) => {
                e.preventDefault()
                add()
              }}
            >
              <div className="flex flex-wrap gap-1">
                {(['schedule', 'webhook', 'im'] as const).map((k) => {
                  const Icon = icons[k]
                  return (
                    <Button
                      key={k}
                      size="sm"
                      type="button"
                      aria-pressed={kind === k}
                      variant={kind === k ? 'primary' : 'ghost'}
                      onClick={() => {
                        choose(k)
                        change.reset()
                      }}
                    >
                      <Icon size={14} />
                      {t('projectAgent.' + k)}
                    </Button>
                  )
                })}
              </div>
              {kind === 'im' ? (
                <>
                  <p className="text-xs text-text-muted">{t('projectTriggers.roomHint')}</p>
                  <select
                    className={field + ' w-full'}
                    aria-label={t('projectTriggers.channel')}
                    value={channel}
                    onChange={(e) => setChannel(e.target.value)}
                    required
                  >
                    <option value="">{t('projectTriggers.channel')}</option>
                    {rooms.data?.rooms
                      .filter((r) => !r.computerId)
                      .map((r) => (
                        <option key={r.channelId} value={r.channelId}>
                          {r.serverName} / {r.channelName}
                        </option>
                      ))}
                  </select>
                </>
              ) : (
                <>
                  <textarea
                    required
                    maxLength={8192}
                    rows={2}
                    aria-label={t('projectTriggers.task')}
                    className={field + ' w-full resize-y'}
                    placeholder={t('projectTriggers.task')}
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                  />
                  {kind === 'schedule' ? (
                    <label className="flex flex-wrap items-center gap-2 text-xs">
                      {t('projectTriggers.minutes')}
                      <input
                        className={field + ' w-28'}
                        type="number"
                        min={5}
                        max={10080}
                        required
                        value={minutes}
                        onChange={(e) => setMinutes(e.target.value)}
                      />
                    </label>
                  ) : (
                    <p className="text-xs text-text-muted">{t('projectTriggers.fixed')}</p>
                  )}
                </>
              )}
              <Button
                size="sm"
                type="submit"
                disabled={busy || (kind === 'im' ? !channel : !prompt.trim())}
              >
                {t('projectTriggers.add')}
              </Button>
            </form>
          )}
          {(change.isError || list.isError || (kind === 'im' && rooms.isError)) && (
            <p role="alert">{t('control.error')}</p>
          )}
          {entries.map((trigger) => {
            const room = rooms.data?.rooms.find((r) => r.channelId === trigger.channelId)
            return (
              <article
                key={trigger.id}
                className="space-y-2 border-t border-text-muted/15 pt-3 text-sm"
              >
                <p className="flex flex-wrap items-center gap-2 font-semibold">
                  {t('projectAgent.' + trigger.kind)}
                  {trigger.intervalMinutes && (
                    <span>{t('projectTriggers.interval', { count: trigger.intervalMinutes })}</span>
                  )}
                  {!trigger.active && (
                    <span className="text-text-muted">{t('projectTriggers.paused')}</span>
                  )}
                  {room && (
                    <a
                      className="inline-flex items-center gap-1 text-primary"
                      href={
                        '/app/servers/' +
                        encodeURIComponent(room.serverSlug) +
                        '/channels/' +
                        room.channelId
                      }
                    >
                      {room.serverName} / {room.channelName}
                      <ArrowUpRight size={13} />
                    </a>
                  )}
                </p>
                {trigger.prompt && (
                  <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{trigger.prompt}</p>
                )}
                {trigger.kind === 'webhook' && (
                  <code className="block select-all break-all text-xs text-text-muted">
                    {location.origin + '/api/cloud/events/' + trigger.id}
                  </code>
                )}
                {trigger.nextRunAt && (
                  <p className="text-xs text-text-muted">
                    {t('projectTriggers.next', {
                      date: new Date(trigger.nextRunAt).toLocaleString(),
                    })}
                  </p>
                )}
                {trigger.issue && (
                  <p role="status" className="text-xs">
                    {t(
                      trigger.issue === 'still_running'
                        ? 'projectTriggers.skipped'
                        : 'projectTriggers.issue',
                    )}
                  </p>
                )}
                <div className="flex flex-wrap gap-1">
                  {(
                    [
                      trigger.active ? 'pause' : 'resume',
                      ...(trigger.kind === 'webhook' ? ['rotate'] : []),
                      'remove',
                    ] as ShadowTriggerAction[]
                  ).map((action) => {
                    const key = trigger.id + action
                    return (
                      <Button
                        key={key}
                        size="sm"
                        variant="ghost"
                        disabled={
                          busy || !!issued || (!enabled && !['pause', 'remove'].includes(action))
                        }
                        onClick={() => {
                          if (['remove', 'rotate'].includes(action) && confirm !== key) {
                            setConfirm(key)
                            return
                          }
                          change.mutate({ trigger, action })
                        }}
                      >
                        {t(
                          confirm === key ? 'projectTriggers.confirm' : 'projectTriggers.' + action,
                        )}
                      </Button>
                    )
                  })}
                  {confirm.startsWith(trigger.id) && (
                    <Button size="sm" variant="ghost" onClick={() => setConfirm('')}>
                      {t('common.cancel')}
                    </Button>
                  )}
                </div>
              </article>
            )
          })}
        </>
      )}
    </section>
  )
}
