import type { ShadowManagedComputer } from '@shadowob/sdk'
import { Button, Input } from '@shadowob/ui'
import { useMutation } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError, fetchApi } from '../../lib/api'

export function AppDomain({
  item,
  refresh,
}: {
  item: ShadowManagedComputer
  refresh: () => Promise<unknown>
}) {
  const { t } = useTranslation()
  const [name, setName] = useState('')
  const [remove, setRemove] = useState(false)
  const alias = item.app?.customDomain
  const verified = !!alias?.verifiedUntil && Date.parse(alias.verifiedUntil) > Date.now()
  const action = useMutation({
    mutationFn: (method: string) =>
      fetchApi('/api/cloud/computers/' + item.id + '/app/domain', {
        method,
        body: JSON.stringify({
          domain: alias?.name ?? name.trim(),
          generation: item.appGeneration,
        }),
      }),
    onSuccess: async () => {
      setName('')
      setRemove(false)
      await refresh()
    },
  })
  return (
    <details className="rounded-lg border border-white/10 p-3 text-sm">
      <summary className="cursor-pointer">
        {t('appSetup.domain')}
        {alias ? ' · ' + alias.name : ''}
      </summary>
      {alias ? (
        <div className="mt-2 space-y-2">
          {verified && (
            <a
              className="underline"
              href={'https://' + alias.name}
              rel="noopener noreferrer"
              target="_blank"
            >
              {alias.name}
            </a>
          )}
          <p>{t('appSetup.dns')}</p>
          <code className="block select-all break-all">
            _shadow.{alias.name} TXT {alias.challenge}
          </code>
          <code className="block select-all break-all">
            {alias.name} CNAME {item.app?.domain}
          </code>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={action.isPending} onClick={() => action.mutate('POST')}>
              {t(verified ? 'appSetup.renew' : 'appSetup.verify')}
            </Button>
            <Button
              variant="glass"
              size="sm"
              disabled={action.isPending}
              onClick={() => (remove ? action.mutate('DELETE') : setRemove(true))}
            >
              {t(remove ? 'access.confirmDelete' : 'appSetup.unbind')}
            </Button>
          </div>
        </div>
      ) : (
        <div className="mt-2 flex flex-wrap gap-2">
          <Input
            value={name}
            className="max-w-64"
            aria-label={t('appSetup.domain')}
            onChange={(e) => setName(e.target.value)}
          />
          <Button
            size="sm"
            disabled={action.isPending || !name.trim()}
            onClick={() => action.mutate('PUT')}
          >
            {t('appSetup.bind')}
          </Button>
        </div>
      )}
      {action.error && (
        <p role="alert">
          {t(
            action.error instanceof ApiError && action.error.status === 422
              ? 'appSetup.unverified'
              : 'control.error',
          )}
        </p>
      )}
    </details>
  )
}
export type VariablePatch = Record<string, string | null>
export function AppVariables({
  keys,
  changes,
  change,
}: {
  keys: string[]
  changes: VariablePatch
  change: (values: VariablePatch) => void
}) {
  const { t } = useTranslation()
  const [name, setName] = useState('')
  const [value, setValue] = useState('')
  const names = Array.from(new Set([...keys, ...Object.keys(changes)])).sort()
  return (
    <details className="rounded-lg border border-white/10 p-3 text-sm">
      <summary className="cursor-pointer">
        {t('appSetup.variables')} · {names.length}
      </summary>
      <p className="my-2 text-text-muted">{t('appSetup.hint')}</p>
      {names.map((key) => (
        <div className="my-1 flex flex-wrap items-center gap-2" key={key}>
          <code>{key}</code>
          {key in changes ? (
            <>
              <span>{t(changes[key] === null ? 'appSetup.removing' : 'appSetup.changing')}</span>
              <Button
                size="sm"
                variant="glass"
                onClick={() => {
                  const next = { ...changes }
                  delete next[key]
                  change(next)
                }}
              >
                {t('common.cancel')}
              </Button>
            </>
          ) : (
            <>
              <Button
                size="sm"
                variant="glass"
                onClick={() => {
                  setName(key)
                  setValue('')
                }}
              >
                {t('appSetup.edit')}
              </Button>
              <Button size="sm" variant="glass" onClick={() => change({ ...changes, [key]: null })}>
                {t('access.delete')}
              </Button>
            </>
          )}
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-2">
        <Input
          className="max-w-48"
          placeholder={t('appSetup.key')}
          value={name}
          onChange={(e) => setName(e.target.value.toUpperCase())}
        />
        <Input
          className="max-w-56"
          placeholder={t('appSetup.value')}
          type="password"
          autoComplete="new-password"
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
        <Button
          size="sm"
          disabled={!/^[A-Z][A-Z0-9_]{0,63}$/.test(name) || !value || value.length > 4096}
          onClick={() => {
            change({ ...changes, [name]: value })
            setValue('')
            setName('')
          }}
        >
          {t('appSetup.add')}
        </Button>
      </div>
    </details>
  )
}
