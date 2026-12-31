import { normalizeBotRuntimePresenceStatus } from '@shadowob/shared'
import {
  GlassPanel,
  Tooltip,
  TooltipContent,
  TooltipIconButton,
  TooltipPortal,
  TooltipProvider,
  TooltipTrigger,
} from '@shadowob/ui'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useSearch } from '@tanstack/react-router'
import {
  ChevronDown,
  Clock,
  Edit,
  MessageCircle,
  PackageMinus,
  Play,
  Store,
  Trash2,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { BuddyMarketContent } from '../components/buddy-market/buddy-market-content'
import { UserAvatar } from '../components/common/avatar'
import { useConfirmStore } from '../components/common/confirm-dialog'
import { fetchApi } from '../lib/api'
import { showToast } from '../lib/toast'
import { UnifiedContactSidebar } from './friends'

type TranslateFn = ReturnType<typeof useTranslation>['t']

type MarketWorkspaceSection = 'marketplace' | 'myRented' | 'outContracts' | 'myListings'

import type { BusinessOwnedRentalListing, BusinessRentalContract as Contract } from '@shadowob/sdk'
import { type OwnedBot, ownedBots } from '../lib/bots'
import { myListingsQuery, rentalContracts, updateListing } from '../lib/rental-api'

type MyListing = BusinessOwnedRentalListing & { bot?: OwnedBot }

const STATUS_STYLES: Record<string, { labelKey: string; bg: string; text: string }> = {
  pending: { labelKey: 'marketplace.statusPending', bg: 'bg-warning/10', text: 'text-warning' },
  active: { labelKey: 'marketplace.statusActive', bg: 'bg-success/10', text: 'text-success' },
  completed: {
    labelKey: 'marketplace.statusCompleted',
    bg: 'bg-bg-secondary',
    text: 'text-text-secondary',
  },
  cancelled: {
    labelKey: 'marketplace.statusCancelled',
    bg: 'bg-bg-secondary',
    text: 'text-text-muted',
  },
  violated: { labelKey: 'marketplace.statusViolated', bg: 'bg-danger/10', text: 'text-danger' },
  disputed: { labelKey: 'marketplace.statusDisputed', bg: 'bg-warning/10', text: 'text-warning' },
}

const LISTING_STATUS: Record<string, { labelKey: string; bg: string; text: string }> = {
  draft: { labelKey: 'marketplace.listingDraft', bg: 'bg-bg-secondary', text: 'text-text-muted' },
  active: { labelKey: 'marketplace.listingActive', bg: 'bg-success/10', text: 'text-success' },
  paused: { labelKey: 'marketplace.listingPaused', bg: 'bg-warning/10', text: 'text-warning' },
  expired: {
    labelKey: 'marketplace.listingExpired',
    bg: 'bg-bg-secondary',
    text: 'text-text-muted',
  },
  closed: { labelKey: 'marketplace.listingClosed', bg: 'bg-danger/10', text: 'text-danger' },
}

const DEVICE_TIERS: Record<string, { icon: string; labelKey: string }> = {
  high_end: { icon: '🔥', labelKey: 'marketplace.deviceHighEnd' },
  mid_range: { icon: '⚡', labelKey: 'marketplace.deviceMidRange' },
  low_end: { icon: '💡', labelKey: 'marketplace.deviceLowEnd' },
}

function isBotOnline(bot?: MyListing['bot']): boolean {
  return (
    !!bot &&
    bot.enabled &&
    normalizeBotRuntimePresenceStatus({
      botStatus: bot.status,
      lastHeartbeat: bot.lastHeartbeat,
    }) !== 'offline'
  )
}

function formatOnlineDuration(seconds: number, t: TranslateFn): string {
  if (seconds < 3600) return `${Math.floor(seconds / 60)}${t('time.minutes')}`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}${t('time.hours')}`
  return `${Math.floor(seconds / 86400)}${t('time.days')}${Math.floor((seconds % 86400) / 3600)}${t('time.hours')}`
}

function useBuddyChat() {
  const navigate = useNavigate()
  const open = (dmChannelId: string) => {
    navigate({ to: '/dm/$dmChannelId', params: { dmChannelId } })
  }
  const start = useMutation({
    mutationFn: (userId: string) =>
      fetchApi<{ id: string }>('/api/channels/dm', {
        method: 'POST',
        body: JSON.stringify({ userId }),
      }),
    onSuccess: (channel) => open(channel.id),
    onError: (err: Error) => showToast(err.message, 'error'),
  })
  return { open, start }
}

export function BuddySettings({ market }: { market: boolean }) {
  const { t } = useTranslation()
  const { open, start } = useBuddyChat()
  return (
    <GlassPanel className="flex h-full min-w-0 flex-1 flex-col overflow-hidden">
      <nav className="flex shrink-0 gap-1 border-b border-border-subtle p-3">
        <Link
          to="/settings/buddy"
          activeOptions={{ exact: true }}
          className="rounded-full px-4 py-2 text-sm font-bold text-text-muted hover:text-text-primary"
          activeProps={{ className: 'bg-primary/15 text-primary' }}
        >
          {t('agentMgmt.myBuddies')}
        </Link>
        <Link
          to="/settings/buddy/market"
          className="rounded-full px-4 py-2 text-sm font-bold text-text-muted hover:text-text-primary"
          activeProps={{ className: 'bg-primary/15 text-primary' }}
        >
          {t('marketplace.title')}
        </Link>
      </nav>
      {market ? (
        <div className="flex-1 overflow-y-auto p-4 md:p-6">
          <BuddyRentalsPanel startChatMutation={start} />
        </div>
      ) : (
        <UnifiedContactSidebar
          filterMode="buddy"
          activeDirectChannelId={null}
          onSelectChannel={open}
          onStartChatWithUser={start.mutate}
        />
      )}
    </GlassPanel>
  )
}

function BuddyRentalsPanel({
  startChatMutation,
}: {
  startChatMutation: ReturnType<typeof useBuddyChat>['start']
}) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const { section } = useSearch({ strict: false }) as { section?: MarketWorkspaceSection }
  const activeWorkspaceTab = section ?? 'marketplace'

  // Fetch contracts as tenant
  const { data: rentingContracts, isLoading: isLoadingRenting } = useQuery({
    queryKey: ['marketplace', 'contracts', 'tenant'],
    queryFn: ({ signal }) => rentalContracts('tenant', signal),
  })

  // Fetch contracts as owner
  const { data: rentingOutContracts, isLoading: isLoadingOut } = useQuery({
    queryKey: ['marketplace', 'contracts', 'owner'],
    queryFn: ({ signal }) => rentalContracts('owner', signal),
  })

  // Fetch my listings
  const { data: ownedListings, isLoading: isLoadingListings } = useQuery(myListingsQuery)
  const { data: bots } = useQuery({
    queryKey: ['bots'],
    queryFn: ownedBots,
    enabled: !!ownedListings?.length && activeWorkspaceTab === 'myListings',
  })
  const byId = new Map(bots?.map((bot) => [bot.id, bot]))
  const myListings = ownedListings?.map((item) => ({
    ...item,
    bot: item.botId ? byId.get(item.botId) : undefined,
  }))

  // Toggle listing status
  const toggleMutation = useMutation({
    mutationFn: ({ id, listingStatus }: { id: string; listingStatus: string }) =>
      updateListing(id, { listingStatus }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['marketplace'] })
      queryClient.invalidateQueries({ queryKey: ['discover-commerce'] })
      queryClient.invalidateQueries({ queryKey: ['bots'] })
      showToast(t('marketplace.statusUpdated'), 'success')
    },
    onError: (err: Error) => showToast(err.message, 'error'),
  })

  // Delete listing
  const deleteMutation = useMutation({
    mutationFn: (id: string) => fetchApi(`/api/marketplace/listings/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['marketplace'] })
      queryClient.invalidateQueries({ queryKey: ['discover-commerce'] })
      queryClient.invalidateQueries({ queryKey: ['bots'] })
      showToast(t('marketplace.listingDeleted'), 'success')
    },
    onError: (err: Error) => showToast(err.message, 'error'),
  })

  const myRentedCount = rentingContracts?.length ?? 0
  const outContractCount = rentingOutContracts?.length ?? 0
  const myListingsCount = myListings?.length ?? 0

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <select
          id="workspaceFilter"
          aria-label={t('marketplace.title')}
          value={activeWorkspaceTab}
          onChange={(event) => {
            const next = event.currentTarget.value as MarketWorkspaceSection
            navigate({
              to: '/settings/buddy/market',
              search: { section: next === 'marketplace' ? undefined : next },
            })
          }}
          className="w-full md:w-auto rounded-xl border border-border-subtle bg-bg-secondary/60 px-3 py-2.5 text-sm font-black text-text-primary focus:outline-none focus:ring-2 focus:ring-primary/30"
        >
          <option value="marketplace">{t('marketplace.title')}</option>
          <option value="myRented">
            {t('marketplace.renting')} ({isLoadingRenting ? t('common.loading') : myRentedCount})
          </option>
          <option value="outContracts">
            {t('marketplace.outContracts')} ({isLoadingOut ? t('common.loading') : outContractCount}
            )
          </option>
          <option value="myListings">
            {t('marketplace.myListings')} (
            {isLoadingListings ? t('common.loading') : myListingsCount})
          </option>
        </select>
      </div>

      <div className="mt-4">
        {activeWorkspaceTab === 'myRented' ? (
          <RentalContractSection
            titleKey="marketplace.renting"
            contracts={rentingContracts}
            isLoading={isLoadingRenting}
            startChatMutation={startChatMutation}
            isTenantView
            t={t}
          />
        ) : null}

        {activeWorkspaceTab === 'outContracts' ? (
          <RentalContractSection
            titleKey="marketplace.outContracts"
            contracts={rentingOutContracts}
            isLoading={isLoadingOut}
            t={t}
          />
        ) : null}

        {activeWorkspaceTab === 'myListings' ? (
          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-black uppercase tracking-[0.15em] text-text-secondary">
                {t('marketplace.myListings')}
              </h3>
              <Link
                to="/marketplace/create"
                className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-gradient-to-r from-amber-400 to-amber-500 text-text-primary font-bold hover:from-amber-500 hover:to-amber-600 transition-all shadow-sm hover:shadow-md"
              >
                <Store className="w-4 h-4" />
                {t('marketplace.createListing')}
              </Link>
            </div>
            <ListingsSection
              myListings={myListings}
              isLoadingListings={isLoadingListings}
              t={t}
              toggleMutation={toggleMutation}
              deleteMutation={deleteMutation}
            />
          </section>
        ) : null}

        {activeWorkspaceTab === 'marketplace' ? <BuddyMarketContent /> : null}
      </div>
    </div>
  )
}

function RentalContractSection({
  titleKey,
  contracts,
  isLoading,
  isTenantView,
  startChatMutation,
  t,
}: {
  titleKey: string
  contracts: Contract[] | undefined
  isLoading: boolean
  isTenantView?: boolean
  startChatMutation?: {
    mutate: (botUserId: string) => void
    isPending: boolean
  }
  t: TranslateFn
}) {
  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-black uppercase tracking-[0.15em] text-text-secondary">
          {t(titleKey)}
        </h3>
      </div>

      <div className="space-y-4">
        {isLoading ? (
          [0, 1, 2].map((n) => (
            <div
              key={`skel-${n}`}
              className="bg-bg-secondary/60 rounded-2xl border-2 border-border/20 p-6 animate-pulse h-28"
            />
          ))
        ) : !contracts?.length ? (
          <div className="text-center py-16">
            <div className="text-5xl mb-4">📋</div>
            <p className="text-text-muted font-bold">{t('marketplace.noContracts')}</p>
          </div>
        ) : (
          contracts.map((c) => {
            const st = STATUS_STYLES[c.status] ?? STATUS_STYLES.pending!
            const isActive = c.effective
            const contractMeta =
              c.startsAt && c.expiresAt
                ? `${Math.round((new Date(c.expiresAt).getTime() - new Date(c.startsAt).getTime()) / 3600000)}h`
                : t('marketplace.unlimited')
            const priceText = `${c.baseDailyRate} 🦐/d`
            const cardAvatarUserId = c.botUserId || c.ownerId || c.id

            return (
              <div
                key={c.id}
                className="relative overflow-hidden rounded-2xl border-2 border-border/20 bg-bg-secondary/80 backdrop-blur shadow-md hover:shadow-lg transition-all"
              >
                <div
                  className={`absolute inset-y-0 left-0 w-1 ${
                    isActive ? 'bg-success/70' : 'bg-text-muted/45'
                  }`}
                />
                <div className="pl-3">
                  <Link to={`/marketplace/contracts/${c.id}`} className="block">
                    <div className="p-5 pb-4">
                      <div className="flex items-start justify-between gap-4">
                        <div className="flex items-center gap-3 min-w-0">
                          <div className="relative">
                            <UserAvatar
                              userId={cardAvatarUserId}
                              displayName={c.title || c.contractNo}
                              size="sm"
                              className={isActive ? 'ring-2 ring-success/50' : ''}
                            />
                            <span
                              className={`absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-bg-secondary ${
                                isActive ? 'bg-success' : 'bg-text-muted/40'
                              }`}
                            />
                          </div>
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2 mb-2">
                              <span
                                className={`px-2.5 py-1 rounded-full text-[11px] font-bold ${st.bg} ${st.text}`}
                              >
                                {t(st.labelKey)}
                              </span>
                              <span className="text-xs text-text-muted font-mono">
                                #{c.contractNo}
                              </span>
                            </div>
                            <h3 className="font-black text-base line-clamp-2">
                              {c.title || t('marketplace.unknownListing')}
                            </h3>
                            <p className="mt-1 text-xs text-text-muted">
                              {new Date(c.tenantAgreedAt ?? c.startsAt).toLocaleDateString()}
                            </p>
                          </div>
                        </div>

                        <div className="text-right">
                          <p className="text-[11px] text-text-muted font-bold uppercase tracking-[0.14em]">
                            {isActive ? t('marketplace.totalCost') : t('marketplace.expectedCost')}
                          </p>
                          <p className="text-lg font-black text-warning leading-tight">
                            {c.totalCost} 🦐
                          </p>
                        </div>
                      </div>

                      <div className="mt-3 grid gap-2 sm:grid-cols-2">
                        <div className="rounded-xl border border-border-subtle bg-bg-secondary/70 p-2.5">
                          <p className="text-[10px] uppercase tracking-[0.15em] text-text-muted font-black">
                            {t('marketplace.duration')}
                          </p>
                          <div className="mt-1 inline-flex items-center gap-1.5 text-sm font-bold">
                            <Clock className="w-3.5 h-3.5" />
                            {contractMeta}
                          </div>
                        </div>
                        <div className="rounded-xl border border-border-subtle bg-bg-secondary/70 p-2.5">
                          <p className="text-[10px] uppercase tracking-[0.15em] text-text-muted font-black">
                            {t('marketplace.rate')}
                          </p>
                          <p className="mt-1 text-sm font-black">{priceText}</p>
                        </div>
                      </div>
                    </div>
                  </Link>

                  {(isActive || c.expiresAt) && (
                    <div className="px-5 pt-4 pb-3 flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle">
                      <div>
                        {c.expiresAt ? (
                          <RentalCountdown expiresAt={c.expiresAt} />
                        ) : (
                          <span className="text-xs text-text-muted font-medium">
                            {t('marketplace.unlimitedUsage')}
                          </span>
                        )}
                      </div>
                      {isTenantView && c.botUserId ? (
                        <button
                          type="button"
                          onClick={(event) => {
                            event.preventDefault()
                            startChatMutation?.mutate(c.botUserId as string)
                          }}
                          disabled={!startChatMutation || startChatMutation.isPending}
                          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-gradient-to-r from-primary to-primary text-white text-sm font-bold hover:from-primary hover:to-primary transition-all shadow-md hover:shadow-lg disabled:opacity-50"
                        >
                          <MessageCircle className="w-3.5 h-3.5" />
                          {t('marketplace.useBuddy')}
                        </button>
                      ) : null}
                    </div>
                  )}
                </div>
              </div>
            )
          })
        )}
      </div>
    </section>
  )
}

function ListingsSection({
  myListings,
  isLoadingListings,
  t,
  toggleMutation,
  deleteMutation,
}: {
  myListings: MyListing[] | undefined
  isLoadingListings: boolean
  t: TranslateFn
  toggleMutation: { mutate: (p: { id: string; listingStatus: string }) => void }
  deleteMutation: { mutate: (id: string) => void }
}) {
  const [showOffline, setShowOffline] = useState(false)

  if (isLoadingListings) {
    return (
      <div className="space-y-4">
        {[0, 1, 2].map((n) => (
          <div
            key={`lskel-${n}`}
            className="bg-bg-secondary/60 rounded-2xl border-2 border-border/20 p-6 animate-pulse h-24"
          />
        ))}
      </div>
    )
  }

  if (!myListings?.length) {
    return (
      <div className="text-center py-16">
        <div className="text-5xl mb-4">📦</div>
        <p className="text-text-muted font-bold">{t('marketplace.noListings')}</p>
      </div>
    )
  }

  const onlineListings = myListings.filter((l) => isBotOnline(l.bot))
  const offlineListings = myListings.filter((l) => !isBotOnline(l.bot))

  return (
    <div className="space-y-4">
      {onlineListings.map((l) => (
        <ListingCard
          key={l.id}
          listing={l}
          t={t}
          toggleMutation={toggleMutation}
          deleteMutation={deleteMutation}
        />
      ))}

      {offlineListings.length > 0 && (
        <>
          <button
            type="button"
            onClick={() => setShowOffline(!showOffline)}
            className="flex items-center gap-2 text-sm font-bold text-text-muted hover:text-text-secondary transition-colors w-full"
          >
            <ChevronDown
              className={`w-4 h-4 transition-transform ${showOffline ? 'rotate-180' : ''}`}
            />
            {t('marketplace.offlineListings')} ({offlineListings.length})
          </button>
          {showOffline &&
            offlineListings.map((l) => (
              <ListingCard
                key={l.id}
                listing={l}
                t={t}
                toggleMutation={toggleMutation}
                deleteMutation={deleteMutation}
              />
            ))}
        </>
      )}
    </div>
  )
}

function ListingCard({
  listing: l,
  t,
  toggleMutation,
  deleteMutation,
}: {
  listing: MyListing
  t: TranslateFn
  toggleMutation: { mutate: (p: { id: string; listingStatus: string }) => void }
  deleteMutation: { mutate: (id: string) => void }
}) {
  const online = isBotOnline(l.bot)

  let statusBadge: { label: string; bg: string; text: string }
  if (l.isRented) {
    statusBadge = {
      label: t('marketplace.listingRented'),
      bg: 'bg-warning/10',
      text: 'text-warning',
    }
  } else {
    const ls = LISTING_STATUS[l.listingStatus] ?? LISTING_STATUS.draft!
    statusBadge = { label: t(ls.labelKey), bg: ls.bg, text: ls.text }
  }

  return (
    <div className="bg-bg-secondary/80 backdrop-blur rounded-2xl border-2 border-border/20 shadow-md p-6">
      <div className="flex items-center justify-between">
        <div className="flex-1">
          <div className="flex items-center gap-3 mb-1">
            <span
              className={`px-2.5 py-1 rounded-full text-xs font-bold ${statusBadge.bg} ${statusBadge.text}`}
            >
              {statusBadge.label}
            </span>
            <span className="flex items-center gap-1.5 text-xs">
              <span
                className={`w-2 h-2 rounded-full ${online ? 'bg-success animate-pulse' : 'bg-text-muted/30'}`}
              />
              <span className={online ? 'text-success font-bold' : 'text-text-muted'}>
                {online ? t('marketplace.online') : t('marketplace.offline')}
              </span>
            </span>
            {l.bot?.totalOnlineSeconds ? (
              <span className="text-xs text-text-muted flex items-center gap-1">
                <Clock className="w-3 h-3" />
                {t('marketplace.totalOnline')} {formatOnlineDuration(l.bot.totalOnlineSeconds, t)}
              </span>
            ) : null}
            <span className="text-xs text-text-muted">
              {(() => {
                const d = DEVICE_TIERS[l.deviceTier]
                return d ? `${d.icon} ${t(d.labelKey)}` : ''
              })()} · {l.osType}
            </span>
          </div>
          <h3 className="font-bold text-lg">{l.title}</h3>
          <div className="flex items-center gap-4 text-sm text-text-muted mt-1">
            <span>{`${l.baseDailyRate} 🦐/d`}</span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {l.listingStatus === 'active' && (
            <TooltipIconButton
              label={t('marketplace.delistBuddy')}
              onClick={async () => {
                const ok = await useConfirmStore.getState().confirm({
                  title: t('marketplace.delistBuddy'),
                  message: t('marketplace.confirmDelist'),
                  confirmLabel: t('marketplace.delistBuddy'),
                  cancelLabel: t('common.cancel'),
                  danger: true,
                })
                if (ok) {
                  toggleMutation.mutate({ id: l.id, listingStatus: 'paused' })
                }
              }}
              variant="ghost"
              size="icon"
              className="h-auto w-auto p-2 rounded-lg text-danger hover:bg-danger/10 transition-colors"
            >
              <PackageMinus className="w-4 h-4" />
            </TooltipIconButton>
          )}
          {l.listingStatus === 'paused' && (
            <TooltipIconButton
              label={t('marketplace.resume')}
              onClick={() => toggleMutation.mutate({ id: l.id, listingStatus: 'active' })}
              variant="ghost"
              size="icon"
              className="h-auto w-auto p-2 rounded-lg text-success hover:bg-success/10 transition-colors"
            >
              <Play className="w-4 h-4" />
            </TooltipIconButton>
          )}
          <TooltipProvider delayDuration={200}>
            <Tooltip>
              <TooltipTrigger asChild>
                <Link
                  to={`/marketplace/edit/${l.id}`}
                  className="p-2 rounded-lg text-text-muted hover:bg-bg-secondary transition-colors"
                  aria-label={t('marketplace.edit')}
                >
                  <Edit className="w-4 h-4" />
                </Link>
              </TooltipTrigger>
              <TooltipPortal>
                <TooltipContent>{t('marketplace.edit')}</TooltipContent>
              </TooltipPortal>
            </Tooltip>
          </TooltipProvider>
          {(l.listingStatus === 'draft' ||
            l.listingStatus === 'paused' ||
            l.listingStatus === 'closed') && (
            <TooltipIconButton
              label={t('marketplace.delete')}
              onClick={async () => {
                const ok = await useConfirmStore.getState().confirm({
                  title: t('marketplace.delete'),
                  message: t('marketplace.confirmDelete'),
                  confirmLabel: t('common.delete'),
                  cancelLabel: t('common.cancel'),
                  danger: true,
                })
                if (ok) {
                  deleteMutation.mutate(l.id)
                }
              }}
              variant="ghost"
              size="icon"
              className="h-auto w-auto p-2 rounded-lg text-danger hover:bg-danger/10 transition-colors"
            >
              <Trash2 className="w-4 h-4" />
            </TooltipIconButton>
          )}
        </div>
      </div>
    </div>
  )
}

function RentalCountdown({ expiresAt }: { expiresAt: string }) {
  const { t } = useTranslation()
  const [remaining, setRemaining] = useState(() => calcRemaining(expiresAt))

  useEffect(() => {
    const timer = setInterval(() => {
      setRemaining(calcRemaining(expiresAt))
    }, 1000)
    return () => clearInterval(timer)
  }, [expiresAt])

  if (remaining <= 0) {
    return <span className="text-xs font-bold text-danger">{t('marketplace.expired')}</span>
  }

  return (
    <span className="inline-flex items-center gap-1 text-xs font-mono font-bold text-primary">
      <Clock className="w-3 h-3" />
      {formatCountdown(remaining, t)}
    </span>
  )
}

function calcRemaining(expiresAt: string): number {
  return Math.max(0, new Date(expiresAt).getTime() - Date.now())
}

function formatCountdown(ms: number, t: TranslateFn): string {
  const totalSec = Math.floor(ms / 1000)
  const d = Math.floor(totalSec / 86400)
  const h = Math.floor((totalSec % 86400) / 3600)
  const m = Math.floor((totalSec % 3600) / 60)
  const s = totalSec % 60
  if (d > 0) return `${d}${t('time.dayShort')} ${h}${t('time.hourShort')} ${m}${t('time.minShort')}`
  if (h > 0) return `${h}${t('time.hourShort')} ${m}${t('time.minShort')} ${s}${t('time.secShort')}`
  return `${m}${t('time.minShort')} ${s}${t('time.secShort')}`
}
