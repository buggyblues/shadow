import type { ShadowApplicationGrant, ShadowManagedComputer } from '@shadowob/sdk'
import { Button } from '@shadowob/ui'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Cable, ChevronRight } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { fetchApi } from '../../lib/api'

export function ApplicationSessions({
  item,
  challenge,
  onClose,
  enabled,
}: {
  item: ShadowManagedComputer
  challenge?: string
  onClose?: () => void
  enabled: boolean
}) {
  const { t } = useTranslation()
  const [expanded, expand] = useState(false)
  const path = '/api/cloud/computers/' + item.id + '/applications'
  const grants = useQuery({
    queryKey: ['application-grants', item.id],
    enabled: expanded || !!challenge,
    queryFn: () => fetchApi<{ sessions: ShadowApplicationGrant[] }>(path),
    retry: false,
    refetchInterval: 30000,
  })
  const [checked, check] = useState('')
  const [paired, setPaired] = useState(false)
  const change = useMutation({
    mutationFn: (sessionId?: string) =>
      sessionId
        ? fetchApi(path + '/' + sessionId, { method: 'DELETE' })
        : fetchApi(path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ challenge }),
          }),
    onSuccess: async (_, id) => {
      await grants.refetch()
      if (!id) {
        expand(true)
        check('')
        setPaired(true)
        onClose?.()
      } else setPaired(false)
    },
  })
  const show = !!challenge || expanded
  return (
    <section className="space-y-3 rounded-xl border border-text-muted/15 p-3">
      {challenge ? (
        <div className="space-y-3">
          <h3 className="inline-flex items-center gap-2 text-base font-bold">
            <Cable size={18} />
            {t('studioPair.approve', { name: item.workspace.name })}
          </h3>
          <p className="text-sm text-text-muted">{t('studioPair.warning')}</p>
          <p className="font-mono text-2xl font-bold tracking-[0.16em]">
            {challenge.slice(0, 8).toUpperCase()}
          </p>
          {enabled ? (
            <label className="flex items-start gap-2">
              <input
                className="mt-1"
                type="checkbox"
                checked={checked === challenge}
                onChange={(e) => check(e.target.checked ? challenge : '')}
              />
              {t('studioPair.verify')}
            </label>
          ) : (
            <p role="alert">{t('control.disabled')}</p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={change.isPending || checked !== challenge || !enabled}
              onClick={() => change.mutate(undefined)}
            >
              {t('studioPair.connect')}
            </Button>
            <Button size="sm" variant="ghost" disabled={change.isPending} onClick={onClose}>
              {t('common.cancel')}
            </Button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          className="flex w-full items-center gap-2 font-medium"
          aria-expanded={show}
          onClick={() => expand(!expanded)}
        >
          <ChevronRight size={16} className={expanded ? 'rotate-90' : ''} />
          {t('studioPair.connections')}
        </button>
      )}
      {show && (
        <>
          {paired && (
            <p role="status" className="text-primary">
              {t('studioPair.paired')}
            </p>
          )}
          {(grants.isError || change.isError) && <p role="alert">{t('studioPair.error')}</p>}
          {!challenge && grants.data?.sessions.length === 0 && (
            <p className="text-xs text-text-muted">{t('studioPair.none')}</p>
          )}
          {grants.data?.sessions.map((row) => (
            <div key={row.id} className="flex flex-wrap items-center gap-3 text-xs">
              <b className="font-mono">{row.code}</b>
              <time dateTime={row.expiresAt}>
                {t('studioPair.until', { time: new Date(row.expiresAt).toLocaleTimeString() })}
              </time>
              <Button
                size="sm"
                variant="ghost"
                className="ml-auto"
                disabled={change.isPending}
                onClick={() => change.mutate(row.id)}
              >
                {t('studioPair.revoke')}
              </Button>
            </div>
          ))}
        </>
      )}
    </section>
  )
}
