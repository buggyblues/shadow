import type {
  ShadowComputerControlInput,
  ShadowProjectTemplate,
  ShadowSandboxWorkspace,
} from '@shadowob/sdk'
import { Button, Input } from '@shadowob/ui'
import {
  AppWindow,
  Check,
  FileCode2,
  FolderInput,
  Globe2,
  Play,
  SquareTerminal,
} from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

const starters = [
  ['blank', SquareTerminal, 'bg-indigo-500/10 text-indigo-500'],
  ['static', Globe2, 'bg-teal-500/10 text-teal-500'],
  ['node', AppWindow, 'bg-lime-500/10 text-lime-600'],
  ['python', FileCode2, 'bg-amber-500/10 text-amber-500'],
] as const

export function ProjectStarters({
  available,
  canLaunch,
  pending,
  submit,
  onCancel,
}: {
  available: ShadowSandboxWorkspace[]
  canLaunch: boolean
  pending: boolean
  submit: (input: ShadowComputerControlInput, key: string) => void
  onCancel?: () => void
}) {
  const { t } = useTranslation()
  const [name, setName] = useState('')
  const [workspaceId, setWorkspace] = useState('')
  const [template, choose] = useState<ShadowProjectTemplate>('blank')
  const [launch, setLaunch] = useState(canLaunch)
  const [key, rekey] = useState(() => crypto.randomUUID())
  const boot = canLaunch && launch
  const pick = (value: ShadowProjectTemplate) => {
    choose(value)
    setWorkspace('')
    rekey(crypto.randomUUID())
  }
  return (
    <form
      className="space-y-6 py-3"
      onSubmit={(e) => {
        e.preventDefault()
        if (pending || (!workspaceId && !name.trim())) return
        const source = workspaceId ? { workspaceId } : { name: name.trim(), template }
        submit(boot ? { ...source, launch: true } : source, key)
      }}
    >
      <header>
        <h2 className="text-2xl font-bold tracking-tight">{t('studioCloud.create')}</h2>
        <p className="mt-1 text-text-muted">{t('studioCloud.intro')}</p>
      </header>
      <fieldset disabled={pending} className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {starters.map(([value, Icon, color]) => {
          const selected = !workspaceId && template === value
          return (
            <button
              type="button"
              key={value}
              aria-pressed={selected}
              onClick={() => pick(value)}
              className={
                'flex flex-col items-start rounded-2xl border p-5 text-left transition hover:border-primary ' +
                (selected
                  ? 'border-primary bg-primary/5 ring-1 ring-primary'
                  : 'border-text-muted/20 bg-bg-secondary')
              }
            >
              <div className="mb-5 flex w-full items-start justify-between">
                <span className={'inline-flex rounded-xl p-2.5 ' + color}>
                  <Icon size={26} strokeWidth={1.7} />
                </span>
                {selected && <Check className="text-primary" size={18} />}
              </div>
              <strong className="text-base">{t('studioCloud.' + value)}</strong>
              <p className="mt-1 flex-1 text-sm leading-5 text-text-muted">
                {t('studioCloud.' + value + 'Hint')}
              </p>
              <code
                dir="ltr"
                className="mt-5 block rounded-md bg-bg-tertiary px-2 py-1 text-xs text-text-secondary"
              >
                {
                  { blank: '/work', static: 'index.html', node: 'server.mjs', python: 'app.py' }[
                    value
                  ]
                }
              </code>
            </button>
          )
        })}
      </fieldset>
      {available.length > 0 && (
        <label className="flex flex-wrap items-center gap-2">
          <FolderInput size={16} />
          {t('control.import')}
          <select
            className="min-w-0 max-w-full rounded-lg border border-text-muted/20 bg-bg-deep p-2"
            value={workspaceId}
            disabled={pending}
            onChange={(e) => {
              setWorkspace(e.target.value)
              rekey(crypto.randomUUID())
            }}
          >
            <option value="">{t('control.new')}</option>
            {available.map((w) => (
              <option key={w.workspaceId} value={w.workspaceId}>
                {w.name} · v{w.revision}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="flex flex-wrap items-center gap-3">
        {!workspaceId && (
          <div className="min-w-0 flex-[1_1_230px]">
            <Input
              className="border-text-muted/30 placeholder:text-text-muted"
              required
              aria-label={t('studioCloud.name')}
              placeholder={t('studioCloud.name')}
              maxLength={80}
              value={name}
              disabled={pending}
              onChange={(e) => {
                setName(e.target.value)
                rekey(crypto.randomUUID())
              }}
            />
          </div>
        )}
        {canLaunch && (
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={launch}
              disabled={pending}
              onChange={(e) => {
                setLaunch(e.target.checked)
                rekey(crypto.randomUUID())
              }}
            />
            {t('studioCloud.autoLaunch')}
          </label>
        )}
        <Button type="submit" disabled={pending || (!workspaceId && !name.trim())}>
          <Play size={15} />
          {t(boot ? 'studioCloud.boot' : workspaceId ? 'control.import' : 'common.create')}
        </Button>
        {onCancel && (
          <Button type="button" variant="glass" disabled={pending} onClick={onCancel}>
            {t('common.cancel')}
          </Button>
        )}
      </div>
      {!canLaunch && <p className="text-sm text-text-muted">{t('studioCloud.storageOnly')}</p>}
    </form>
  )
}
