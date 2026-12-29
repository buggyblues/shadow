import { ShadowPlatformClient } from '@shadowob/sdk/platform'
import { useQuery } from '@tanstack/react-query'
import { notificationKeys } from '../lib/notification-center'
import { useAuthStore } from '../stores/auth.store'
import { useDeferredQueryEnabled } from './use-deferred-query-enabled'

export function useUnreadCount() {
  const userId = useAuthStore((state) => state.user?.id ?? '')
  const enabled = useDeferredQueryEnabled({ stage: 'background', priority: 'low', delayMs: 2200 })
  const { data, isError } = useQuery({
    queryKey: notificationKeys.count(userId),
    queryFn: async ({ signal }) =>
      (await new ShadowPlatformClient().listNotifications(null, { limit: 0, signal })).unreadCount,
    enabled: !!userId && enabled,
    staleTime: 30_000,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    retry: false,
  })
  return isError ? 0 : (data ?? 0)
}
