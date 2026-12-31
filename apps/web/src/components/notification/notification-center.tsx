import {
  type ShadowNotificationPage,
  ShadowPlatformClient,
  type ShadowPlatformNotification,
} from '@shadowob/sdk/platform'
import { cn, Popover, PopoverContent, PopoverTrigger } from '@shadowob/ui'
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import {
  Bell,
  Check,
  CheckCheck,
  ChevronRight,
  ClipboardCheck,
  MessageCircle,
  ShoppingBag,
  Users,
  X,
} from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useUnreadCount } from '../../hooks/use-unread-count'
import { fetchApi } from '../../lib/api'
import {
  accountDestination,
  type Decision,
  hubDestination,
  type JoinTarget,
  notificationKeys,
  pendingJoin,
  reviewPath,
} from '../../lib/notification-center'
import { showToast } from '../../lib/toast'
import { useAuthStore } from '../../stores/auth.store'

type Props = {
  className?: string
  rootClassName?: string
  onOpenChange?: (open: boolean) => void
}

function itemIcon(item: ShadowPlatformNotification) {
  switch (item.target.type) {
    case 'order':
      return ShoppingBag
    case 'message':
    case 'project':
    case 'note':
      return MessageCircle
    case 'serverRequest':
    case 'channelRequest':
      return ClipboardCheck
    default:
      return Users
  }
}

// Only request message content while the popover is open. The count is shared
// with the document badge; reconnects and server invalidations refresh both.
export function NotificationCenter({ className, rootClassName, onOpenChange }: Props) {
  const { t } = useTranslation()
  const userId = useAuthStore((state) => state.user?.id ?? '')
  const count = useUnreadCount()
  const [open, setOpen] = useState(false)
  const [unread, setUnread] = useState(false)
  const changeOpen = (value: boolean) => {
    setOpen(value)
    onOpenChange?.(value)
  }
  return (
    <div className={rootClassName}>
      <Popover open={open} onOpenChange={changeOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={
              count > 0 ? t('notification.unreadCount', { count }) : t('notification.title')
            }
            title={t('notification.title')}
            className={cn('relative inline-flex shrink-0 items-center justify-center', className)}
            data-unread={count > 0}
          >
            <Bell size={14} aria-hidden />
            {count > 0 && (
              <span
                className="absolute -top-1.5 -right-2 min-w-4 rounded-full bg-danger px-1 text-[10px] font-bold leading-4 text-white"
                aria-hidden
              >
                {count > 99 ? '99+' : count}
              </span>
            )}
          </button>
        </PopoverTrigger>
        {open && userId && (
          <NotificationList
            key={userId}
            userId={userId}
            unread={unread}
            setUnread={setUnread}
            close={() => changeOpen(false)}
          />
        )}
      </Popover>
    </div>
  )
}

function NotificationList({
  userId,
  unread,
  setUnread,
  close,
}: {
  userId: string
  unread: boolean
  setUnread: (next: boolean) => void
  close: () => void
}) {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const client = useQueryClient()
  const list = useInfiniteQuery({
    queryKey: notificationKeys.list(userId, unread),
    queryFn: ({ pageParam, signal }) =>
      new ShadowPlatformClient().listNotifications(pageParam, { unreadOnly: unread, signal }),
    initialPageParam: null as string | null,
    getNextPageParam: (last: ShadowNotificationPage) => last.nextCursor,
    refetchOnWindowFocus: 'always',
    refetchOnReconnect: true,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  })
  const first = list.data?.pages[0]
  const pages = list.data?.pages ?? []
  const rows = pages.flatMap((page) => page.items)
  const watermark = first?.watermark
  const refresh = () => client.invalidateQueries({ queryKey: notificationKeys.all })
  const read = useMutation({
    mutationFn: (input: { id: string } | { through: string }) => {
      const api = new ShadowPlatformClient()
      return 'id' in input ? api.readNotification(input.id) : api.readNotifications(input.through)
    },
    onSuccess: (data) => {
      client.setQueryData(notificationKeys.count(userId), data.unreadCount)
    },
    onError: () => showToast(t('notification.unavailable'), 'error'),
    onSettled: () => {
      void refresh()
    },
  })
  const review = useMutation({
    mutationFn: ({ target, status }: { target: JoinTarget; status: Decision }) =>
      fetchApi(reviewPath(target), { method: 'PATCH', body: JSON.stringify({ status }) }),
    onSuccess: (_data, { target, status }) => {
      for (const key of target.type === 'channelRequest'
        ? ['channels', 'channel-access']
        : ['servers', 'server-access']) {
        void client.invalidateQueries({ queryKey: [key] })
      }
      showToast(
        t(status === 'approved' ? 'notification.approved' : 'notification.rejected'),
        'success',
      )
    },
    onError: () => showToast(t('notification.unavailable'), 'error'),
    onSettled: refresh,
  })
  const busy = read.isPending || review.isPending
  const activate = async (item: ShadowPlatformNotification) => {
    if (!item.read) {
      try {
        await read.mutateAsync({ id: item.id })
      } catch {
        return
      }
    }
    if (useAuthStore.getState().user?.id !== userId) return
    close()
    const target = item.target
    if (
      target.type === 'project' ||
      target.type === 'projectInvitation' ||
      target.type === 'note' ||
      target.type === 'creator'
    ) {
      window.location.assign(hubDestination(target, window.location.hostname))
      return
    }
    if (item.target.type === 'message')
      void client.invalidateQueries({ queryKey: ['messages', item.target.channelId] })
    if (item.target.type === 'friendRequest')
      void client.invalidateQueries({ queryKey: ['friends-pending'] })
    try {
      await navigate(accountDestination(target, crypto.randomUUID()))
    } catch {
      showToast(t('notification.unavailable'), 'error')
    }
  }
  return (
    <PopoverContent
      side="right"
      align="start"
      sideOffset={10}
      collisionPadding={12}
      className="z-[180] flex w-[min(370px,calc(100vw-24px))] max-h-[min(570px,calc(100dvh-32px))] flex-col overflow-hidden p-0"
      aria-label={t('notification.title')}
    >
      <div className="flex shrink-0 items-center gap-2 px-4 pt-3">
        <h2 className="flex-1 text-sm font-semibold text-text-primary">
          {t('notification.title')}
        </h2>
        {watermark && !!first?.unreadCount && !list.isError && (
          <button
            type="button"
            className="inline-flex items-center gap-1 text-xs text-text-secondary hover:text-primary disabled:opacity-50"
            disabled={busy || list.isFetching}
            onClick={() => read.mutate({ through: watermark })}
          >
            <CheckCheck size={14} />
            {t('notification.markAllRead')}
          </button>
        )}
        <button
          type="button"
          className="rounded-md p-1.5 text-text-muted hover:bg-bg-tertiary"
          aria-label={t('common.close')}
          onClick={close}
        >
          <X size={15} />
        </button>
      </div>
      <div className="flex gap-1 border-b border-border-subtle px-3 py-2">
        {[false, true].map((flag) => (
          <button
            key={String(flag)}
            type="button"
            aria-pressed={unread === flag}
            className={cn(
              'rounded-full px-3 py-1 text-xs',
              unread === flag
                ? 'bg-primary/10 text-primary'
                : 'text-text-secondary hover:bg-bg-tertiary',
            )}
            onClick={() => setUnread(flag)}
          >
            {t(flag ? 'notification.unread' : 'notification.all')}
          </button>
        ))}
      </div>
      <div className="min-h-0 overflow-y-auto overscroll-contain" aria-busy={list.isFetching}>
        {list.isPending ? (
          <p role="status" className="p-6 text-center text-sm text-text-muted">
            {t('common.loading')}
          </p>
        ) : list.isError && !list.isFetchNextPageError ? (
          <div className="space-y-3 p-6 text-center text-sm">
            <p role="alert">{t('notification.unavailable')}</p>
            <button type="button" className="text-primary" onClick={() => void list.refetch()}>
              {t('common.retry')}
            </button>
          </div>
        ) : !rows.length ? (
          <p className="p-6 text-center text-sm text-text-muted">
            {t(unread ? 'notification.caughtUp' : 'notification.empty')}
          </p>
        ) : (
          rows.map((item) => {
            const target = pendingJoin(item)
            const Icon = itemIcon(item)
            return (
              <div
                key={item.id}
                className={cn(
                  'border-b border-border-subtle px-3 py-2.5 last:border-0',
                  !item.read && 'bg-primary/5',
                )}
              >
                <div className="flex items-start gap-1">
                  <button
                    type="button"
                    disabled={busy}
                    className="flex min-w-0 flex-1 items-start gap-2.5 rounded-lg p-1.5 text-left transition hover:bg-bg-tertiary/70"
                    onClick={() => void activate(item)}
                  >
                    <Icon
                      className={cn(
                        'mt-0.5 shrink-0',
                        item.read ? 'text-text-muted' : 'text-primary',
                      )}
                      size={17}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs text-text-secondary">
                        {item.actorName} ·{' '}
                        {t('notification.kind.' + item.kind.replaceAll('.', '_'))}
                      </span>
                      <span className="mt-1 line-clamp-2 break-words text-sm font-medium text-text-primary">
                        {item.title}
                      </span>
                      {item.preview && (
                        <span className="mt-0.5 line-clamp-2 break-words text-xs text-text-secondary">
                          {item.preview}
                        </span>
                      )}
                      <time
                        className="mt-1 block text-[11px] text-text-muted"
                        dateTime={item.createdAt}
                      >
                        {new Date(item.createdAt).toLocaleString(i18n.language, {
                          dateStyle: 'medium',
                          timeStyle: 'short',
                        })}
                      </time>
                    </span>
                    <ChevronRight className="mt-1 shrink-0 text-text-muted" size={14} />
                  </button>
                  {!item.read && (
                    <button
                      type="button"
                      aria-label={t('notification.markRead')}
                      title={t('notification.markRead')}
                      disabled={busy}
                      className="rounded-lg p-2 text-primary hover:bg-bg-tertiary"
                      onClick={() => read.mutate({ id: item.id })}
                    >
                      <Check size={15} />
                    </button>
                  )}
                </div>
                {target && (
                  <div className="ml-8 flex gap-2 py-1">
                    {(['approved', 'rejected'] as const).map((status) => (
                      <button
                        type="button"
                        key={status}
                        className={cn(
                          'rounded-lg px-3 py-1 text-xs font-medium disabled:opacity-50',
                          status === 'approved'
                            ? 'bg-primary/10 text-primary'
                            : 'bg-bg-tertiary text-text-secondary',
                        )}
                        disabled={busy}
                        onClick={() => review.mutate({ target, status })}
                      >
                        {t(status === 'approved' ? 'notification.approve' : 'notification.reject')}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )
          })
        )}
        {list.hasNextPage && (!list.isError || list.isFetchNextPageError) && (
          <button
            type="button"
            disabled={list.isFetching}
            className="w-full py-3 text-center text-xs text-primary disabled:opacity-50"
            onClick={() => void list.fetchNextPage()}
          >
            {t(
              list.isFetchingNextPage
                ? 'common.loading'
                : list.isFetchNextPageError
                  ? 'common.retry'
                  : 'common.loadMore',
            )}
          </button>
        )}
      </div>
    </PopoverContent>
  )
}
