import { normalizePresenceStatus } from '@shadowob/shared'
import {
  Button,
  cn,
  GlassPanel,
  Input,
  Modal,
  ModalBody,
  ModalButtonGroup,
  ModalContent,
  ModalFooter,
  ModalHeader,
  Popover,
  PopoverContent,
  PopoverTrigger,
  ServerAvatar,
  Switch,
  Tooltip,
  TooltipContent,
  TooltipPortal,
  TooltipProvider,
  TooltipTrigger,
} from '@shadowob/ui'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate, useParams } from '@tanstack/react-router'
import {
  Check,
  Compass,
  Copy,
  Globe,
  Lock,
  LogOut,
  MessageCircle,
  Plus,
  Search,
  Settings,
  Trash2,
  UserPlus,
} from 'lucide-react'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useDeferredQueryEnabled } from '../../hooks/use-deferred-query-enabled'
import { useSocketEvent } from '../../hooks/use-socket'
import { fetchApi } from '../../lib/api'
import { copyToClipboard } from '../../lib/clipboard'
import { clearLastChannelId, getLastChannelId, setLastChannelId } from '../../lib/last-channel'
import { showToast } from '../../lib/toast'
import { UnifiedContactSidebar } from '../../pages/friends'
import { useAuthStore } from '../../stores/auth.store'
import { useChatStore } from '../../stores/chat.store'
import { useUIStore } from '../../stores/ui.store'
import { UserAvatar } from '../common/avatar'
import { useConfirmStore } from '../common/confirm-dialog'
import { ContextMenu } from '../common/context-menu'
import { InvitePanel } from '../common/invite-panel'
import { getPresenceAvatarStatusClass } from '../common/presence-avatar'
import { ServerSettingsModal } from './server-settings-modal'
import { UserAvatarMenu } from './user-avatar-menu'

const SERVER_NAVIGATION_STALE_MS = 5 * 60 * 1000
const SERVER_NAVIGATION_GC_MS = 30 * 60 * 1000

interface ServerEntry {
  server: {
    id: string
    name: string
    description: string | null
    slug: string | null
    iconUrl: string | null
    bannerUrl: string | null
    inviteCode: string
    ownerId: string
    isPublic: boolean
  }
  member: { role: string }
}

interface DirectChannelEntry {
  id: string
  lastMessageAt: string | null
  createdAt: string
  otherUser: {
    id: string
    username: string
    displayName: string | null
    avatarUrl: string | null
    status: string
    isBot: boolean
  } | null
}

interface ServerNavigationChannel {
  id: string
  type?: string
  isArchived?: boolean
}

function pickServerNavigationChannel(
  channels: ServerNavigationChannel[],
  preferredChannelId?: string | null,
) {
  const preferredChannel = preferredChannelId
    ? channels.find((channel) => channel.id === preferredChannelId && !channel.isArchived)
    : null
  if (preferredChannel) return preferredChannel

  return (
    channels.find((channel) => !channel.isArchived && channel.type !== 'voice') ??
    channels.find((channel) => !channel.isArchived) ??
    channels[0] ??
    null
  )
}

// Individual server item component to properly use hooks
const ServerItem = memo(function ServerItem({
  server,
  member,
  isActive,
  onSelect,
  onContextMenu,
}: {
  server: ServerEntry['server']
  member: ServerEntry['member']
  isActive: boolean
  onSelect: (id: string, slug?: string | null) => void
  onContextMenu: (e: React.MouseEvent, serverEntry: ServerEntry) => void
}) {
  const handleContextMenu = useCallback(
    (e: React.MouseEvent) => {
      onContextMenu(e, { server, member })
    },
    [onContextMenu, server, member],
  )

  return (
    <div className="relative shrink-0 flex items-center justify-center group/item w-[56px] h-[56px]">
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            onClick={() => onSelect(server.id, server.slug)}
            onContextMenu={handleContextMenu}
            className={cn(
              'w-[56px] h-[56px] transition-all duration-300 flex items-center justify-center overflow-visible bouncy',
              isActive
                ? // Server item should be rounded rect to distinguish from user avatar, with stronger highlight when active
                  'rounded-3xl ring-[3px] ring-primary ring-offset-2 ring-offset-bg-deep shadow-[0_0_24px_rgba(0,243,255,0.4)]'
                : 'rounded-3xl ring-0 hover:ring-[3px] hover:ring-primary/50 hover:shadow-[0_0_16px_rgba(0,243,255,0.15)] opacity-80 hover:opacity-100',
            )}
          >
            <ServerAvatar iconUrl={server.iconUrl} name={server.name} />{' '}
          </button>
        </TooltipTrigger>
        <TooltipPortal>
          <TooltipContent
            side="right"
            className="z-[100] font-bold px-3 py-1.5 text-[14px] bg-bg-secondary/90 backdrop-blur-xl border border-white/10 shadow-[0_4px_24px_rgba(0,0,0,0.4)] rounded-2xl ml-4"
          >
            {server.name}
          </TooltipContent>
        </TooltipPortal>
      </Tooltip>
      {server.isPublic === false && (
        <span className="absolute -top-0.5 -right-0.5 w-4 h-4 rounded-full bg-bg-deep/80 backdrop-blur flex items-center justify-center shadow-sm">
          <Lock size={10} className="text-text-muted" />
        </span>
      )}
    </div>
  )
})

const DirectMessageItem = memo(function DirectMessageItem({
  channel,
  isActive,
  onSelect,
}: {
  channel: DirectChannelEntry
  isActive: boolean
  onSelect: (id: string) => void
}) {
  const peer = channel.otherUser
  if (!peer) return null
  const displayName = peer.displayName ?? peer.username
  const status = normalizePresenceStatus(peer.status)

  return (
    <div className="relative shrink-0 flex items-center justify-center group/item w-[56px] h-[56px]">
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            onClick={() => onSelect(channel.id)}
            className={cn(
              'w-[56px] h-[56px] rounded-full transition-all duration-300 flex items-center justify-center overflow-visible bouncy',
              isActive
                ? 'ring-[3px] ring-primary ring-offset-2 ring-offset-bg-deep shadow-[0_0_24px_rgba(0,243,255,0.4)]'
                : 'ring-0 hover:ring-[3px] hover:ring-primary/50 hover:shadow-[0_0_16px_rgba(0,243,255,0.15)] opacity-80 hover:opacity-100',
            )}
          >
            <UserAvatar
              userId={peer.id}
              avatarUrl={peer.avatarUrl}
              displayName={displayName}
              size="md"
              className="w-[50px] h-[50px]"
            />
          </button>
        </TooltipTrigger>
        <TooltipPortal>
          <TooltipContent
            side="right"
            className="z-[100] font-bold px-3 py-1.5 text-[14px] bg-bg-secondary/90 backdrop-blur-xl border border-white/10 shadow-[0_4px_24px_rgba(0,0,0,0.4)] rounded-2xl ml-4"
          >
            {displayName}
          </TooltipContent>
        </TooltipPortal>
      </Tooltip>
      <span
        className={cn(
          'absolute -bottom-0.5 -right-0.5 w-3.5 h-3.5 rounded-full border-[2.5px] border-[#12121a] z-10',
          getPresenceAvatarStatusClass(status),
        )}
      />
    </div>
  )
})

export function ServerSidebar({ onNavigate }: { onNavigate?: () => void } = {}) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { channelId } = useParams({ strict: false }) as { channelId?: string }
  const queryClient = useQueryClient()
  const activeServerId = useChatStore((state) => state.activeServerId)
  const activeChannelId = useChatStore((state) => state.activeChannelId)
  const setActiveServer = useChatStore((state) => state.setActiveServer)
  const [showCreate, setShowCreate] = useState(false)
  const [showJoin, setShowJoin] = useState(false)
  const [showAddMenu, setShowAddMenu] = useState(false)
  const [showDmPicker, setShowDmPicker] = useState(false)
  const [newName, setNewName] = useState('')
  const [isPublic, setIsPublic] = useState(true)
  const [joinCode, setJoinCode] = useState('')
  const [copiedId, setCopiedId] = useState(false)
  const [inviteServerId, setInviteServerId] = useState<string | null>(null)
  const [settingsServerId, setSettingsServerId] = useState<string | null>(null)
  const [contextMenu, setContextMenu] = useState<{
    x: number
    y: number
    server: ServerEntry
  } | null>(null)
  const serverNavigationRequestRef = useRef(0)
  const { user } = useAuthStore()
  const createServerNameInputRef = useRef<HTMLInputElement>(null)
  const loadServerNavigation = useDeferredQueryEnabled({
    stage: 'navigation',
    priority: 'high',
  })
  // Listen for 'create-server' pending action from task center
  const pendingAction = useUIStore((s) => s.pendingAction)
  const setPendingAction = useUIStore((s) => s.setPendingAction)
  useEffect(() => {
    if (pendingAction === 'create-server') {
      setShowCreate(true)
      setPendingAction(null)
    }
  }, [pendingAction, setPendingAction])

  useEffect(() => {
    if (showCreate) {
      requestAnimationFrame(() => createServerNameInputRef.current?.focus())
    }
  }, [showCreate])

  const { data: servers = [], isLoading: isServersLoading } = useQuery({
    queryKey: ['servers'],
    queryFn: () => fetchApi<ServerEntry[]>('/api/servers'),
    enabled: loadServerNavigation,
    staleTime: SERVER_NAVIGATION_STALE_MS,
    gcTime: SERVER_NAVIGATION_GC_MS,
    placeholderData: (previous) => previous,
  })
  const showServerSkeleton = servers.length === 0 && (!loadServerNavigation || isServersLoading)

  const { data: directChannels = [] } = useQuery({
    queryKey: ['direct-channels'],
    queryFn: () => fetchApi<DirectChannelEntry[]>('/api/channels/dm'),
    enabled: loadServerNavigation,
    staleTime: SERVER_NAVIGATION_STALE_MS,
    gcTime: SERVER_NAVIGATION_GC_MS,
    placeholderData: (previous) => previous,
  })

  const settingsServer = settingsServerId
    ? servers.find((entry) => entry.server.id === settingsServerId)?.server
    : undefined
  const settingsServerForModal = settingsServer
    ? { ...settingsServer, slug: settingsServer.slug ?? '' }
    : undefined
  const settingsServerSlug = settingsServer?.slug ?? settingsServer?.id ?? ''

  const sortedDirectChannels = useMemo(() => {
    return [...directChannels]
      .filter((channel) => {
        const peer = channel.otherUser
        if (!peer) return false
        return !(peer.isBot && normalizePresenceStatus(peer.status) === 'offline')
      })
      .sort((a, b) => {
        const aTime = a.lastMessageAt ? new Date(a.lastMessageAt).getTime() : 0
        const bTime = b.lastMessageAt ? new Date(b.lastMessageAt).getTime() : 0
        return bTime - aTime
      })
  }, [directChannels])

  const createServer = useMutation({
    mutationFn: ({ name, isPublic }: { name: string; isPublic: boolean }) =>
      fetchApi<{ id: string; slug: string | null }>('/api/servers', {
        method: 'POST',
        body: JSON.stringify({ name, isPublic }),
      }),
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['servers'] })
      setShowCreate(false)
      setNewName('')
      setIsPublic(true)
      handleSelect(data.id, data.slug)
    },
  })

  useSocketEvent('server:joined', () => {
    queryClient.invalidateQueries({ queryKey: ['servers'] })
  })

  useSocketEvent('message:new', () => {
    queryClient.invalidateQueries({ queryKey: ['direct-channels'] })
  })

  useSocketEvent('message:created', () => {
    queryClient.invalidateQueries({ queryKey: ['direct-channels'] })
  })

  const joinServer = useMutation({
    mutationFn: (inviteCode: string) =>
      fetchApi<{ id: string; slug: string | null }>('/api/servers/_/join', {
        method: 'POST',
        body: JSON.stringify({ inviteCode }),
      }),
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['servers'] })
      setShowJoin(false)
      setJoinCode('')
      handleSelect(data.id, data.slug)
    },
  })

  const setMobileView = useUIStore((state) => state.setMobileView)

  const leaveServer = useMutation({
    mutationFn: (serverId: string) =>
      fetchApi(`/api/servers/${serverId}/leave`, { method: 'POST' }),
    onSuccess: (_data, serverId) => {
      clearLastChannelId(serverId)
      queryClient.invalidateQueries({ queryKey: ['servers'] })
      queryClient.removeQueries({ queryKey: ['server', serverId] })
      queryClient.removeQueries({ queryKey: ['channels', serverId] })
      setContextMenu(null)
      setActiveServer(null)
      navigate({ to: '/' })
    },
    onError: (error) => {
      showToast(error instanceof Error ? error.message : t('server.deleteServerFailed'), 'error')
    },
  })

  const deleteServer = useMutation({
    mutationFn: (serverId: string) => fetchApi(`/api/servers/${serverId}`, { method: 'DELETE' }),
    onSuccess: (_data, serverId) => {
      clearLastChannelId(serverId)
      queryClient.invalidateQueries({ queryKey: ['servers'] })
      queryClient.removeQueries({ queryKey: ['server', serverId] })
      queryClient.removeQueries({ queryKey: ['channels', serverId] })
      setContextMenu(null)
      setActiveServer(null)
      navigate({ to: '/' })
    },
  })

  const handleContextMenu = useCallback((e: React.MouseEvent, server: ServerEntry) => {
    e.preventDefault()
    setContextMenu({ x: e.clientX, y: e.clientY, server })
  }, [])

  const prefetchChannelBootstrap = useCallback(
    (channelId: string) => {
      void queryClient.prefetchQuery({
        queryKey: ['channel-bootstrap', channelId],
        queryFn: () => fetchApi(`/api/channels/${channelId}/bootstrap?messagesLimit=50`),
        staleTime: SERVER_NAVIGATION_STALE_MS,
        gcTime: SERVER_NAVIGATION_GC_MS,
      })
    },
    [queryClient],
  )

  const closeContextMenu = useCallback(() => setContextMenu(null), [])

  const openFirstChannelForServer = useCallback(
    async (
      serverId: string,
      serverSlug: string,
      requestId: number,
      preferredChannelId?: string | null,
    ) => {
      try {
        const channels = await queryClient.fetchQuery({
          queryKey: ['channels', serverSlug],
          queryFn: ({ signal }) =>
            fetchApi<ServerNavigationChannel[]>(`/api/servers/${serverSlug}/channels`, {
              signal,
            }),
          staleTime: SERVER_NAVIGATION_STALE_MS,
          gcTime: SERVER_NAVIGATION_GC_MS,
        })
        if (serverNavigationRequestRef.current !== requestId) return

        const channel = pickServerNavigationChannel(channels, preferredChannelId)
        if (channel) {
          setLastChannelId(serverId, channel.id)
          prefetchChannelBootstrap(channel.id)
          navigate({
            to: '/servers/$serverSlug/channels/$channelId',
            params: { serverSlug, channelId: channel.id },
          })
          return
        }
      } catch (error) {
        if (serverNavigationRequestRef.current !== requestId) return
        if ((error as { name?: string }).name === 'AbortError') return
      }

      if (serverNavigationRequestRef.current === requestId) {
        navigate({ to: '/servers/$serverSlug', params: { serverSlug } })
      }
    },
    [navigate, prefetchChannelBootstrap, queryClient],
  )

  const handleSelect = useCallback(
    (serverId: string, slug?: string | null) => {
      setActiveServer(serverId)
      setMobileView('channels')
      const serverSlug = slug ?? serverId
      const requestId = ++serverNavigationRequestRef.current
      // Navigate directly into chat; the server index triggers a slower first-paint waterfall.
      const lastChannelId = getLastChannelId(serverId)
      const cachedChannels = queryClient.getQueryData<ServerNavigationChannel[]>([
        'channels',
        serverSlug,
      ])
      const cachedLastChannel = lastChannelId
        ? cachedChannels?.find((channel) => channel.id === lastChannelId && !channel.isArchived)
        : null
      if (cachedLastChannel) {
        prefetchChannelBootstrap(cachedLastChannel.id)
        navigate({
          to: '/servers/$serverSlug/channels/$channelId',
          params: { serverSlug, channelId: cachedLastChannel.id },
        })
      } else {
        void openFirstChannelForServer(serverId, serverSlug, requestId, lastChannelId)
      }
      onNavigate?.()
    },
    [
      navigate,
      onNavigate,
      openFirstChannelForServer,
      prefetchChannelBootstrap,
      queryClient,
      setActiveServer,
      setMobileView,
    ],
  )

  const handleSelectDirectChannel = useCallback(
    (dmChannelId: string) => {
      setActiveServer(null)
      setMobileView('chat')
      navigate({ to: '/dm/$dmChannelId', params: { dmChannelId } })
      onNavigate?.()
    },
    [navigate, onNavigate, setActiveServer, setMobileView],
  )

  return (
    <TooltipProvider delayDuration={200}>
      <GlassPanel className="w-[88px] !overflow-visible flex flex-col items-center py-4 shrink-0 h-full z-50">
        <UserAvatarMenu user={user} onNavigate={onNavigate} />

        <div className="w-8 h-0.5 bg-border/20 rounded-full my-1 shrink-0" />

        {/* Scrollable server list */}
        <div className="flex-1 overflow-y-auto overflow-x-visible px-4 flex flex-col items-center gap-3 min-h-0 py-3 scrollbar-hidden w-full">
          {showServerSkeleton
            ? Array.from({ length: 4 }).map((_, index) => (
                <div
                  key={index}
                  className="h-[56px] w-[56px] shrink-0 animate-pulse rounded-3xl bg-white/8 ring-1 ring-white/5"
                />
              ))
            : servers.map((s) => (
                <ServerItem
                  key={s.server.id}
                  server={s.server}
                  member={s.member}
                  isActive={activeServerId === s.server.id}
                  onSelect={handleSelect}
                  onContextMenu={handleContextMenu}
                />
              ))}
          {sortedDirectChannels.length > 0 && servers.length > 0 && (
            <div className="w-8 h-0.5 bg-border/10 rounded-full shrink-0" />
          )}
          {sortedDirectChannels.map((channel) => (
            <DirectMessageItem
              key={channel.id}
              channel={channel}
              isActive={!activeServerId && activeChannelId === channel.id}
              onSelect={handleSelectDirectChannel}
            />
          ))}
        </div>

        {/* Action buttons — fixed at bottom */}
        <div className="flex flex-col items-center gap-2 pt-2 pb-4 shrink-0">
          <div className="w-8 h-0.5 bg-border/10 rounded-full mb-1" />
          <Tooltip open={showAddMenu ? false : undefined}>
            <TooltipTrigger asChild>
              <div>
                <Popover open={showAddMenu} onOpenChange={setShowAddMenu}>
                  <PopoverTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="w-[48px] h-[48px] rounded-2xl bg-white/5 hover:bg-white/10 text-text-muted hover:text-primary transition-all bouncy"
                    >
                      <Plus size={22} />
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent side="right" align="end" className="w-56 p-2">
                    <button
                      type="button"
                      className="w-full flex items-center gap-2 rounded-xl px-3 py-2 text-sm font-bold text-text-secondary hover:bg-bg-tertiary/70 hover:text-text-primary"
                      onClick={() => {
                        setShowAddMenu(false)
                        setShowCreate(true)
                      }}
                    >
                      <Plus size={15} />
                      {t('server.addMenuServer')}
                    </button>
                    <button
                      type="button"
                      className="w-full flex items-center gap-2 rounded-xl px-3 py-2 text-sm font-bold text-text-secondary hover:bg-bg-tertiary/70 hover:text-text-primary"
                      onClick={() => {
                        setShowAddMenu(false)
                        setShowDmPicker(true)
                      }}
                    >
                      <MessageCircle size={15} />
                      {t('server.addMenuDm')}
                    </button>
                  </PopoverContent>
                </Popover>
              </div>
            </TooltipTrigger>
            <TooltipPortal>
              <TooltipContent
                side="right"
                className="z-[100] font-bold px-3 py-1.5 text-[14px] bg-bg-secondary/90 backdrop-blur-xl border border-white/10 shadow-[0_4px_24px_rgba(0,0,0,0.4)] rounded-2xl ml-4"
              >
                {t('server.add')}
              </TooltipContent>
            </TooltipPortal>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="w-[48px] h-[48px] rounded-2xl bg-white/5 hover:bg-white/10 text-text-muted hover:text-primary transition-all bouncy"
                onClick={() => window.dispatchEvent(new Event('shadow:open-command-palette'))}
                aria-label={t('commandPalette.open')}
              >
                <Search size={20} />
              </Button>
            </TooltipTrigger>
            <TooltipPortal>
              <TooltipContent
                side="right"
                className="z-[100] font-bold px-3 py-1.5 text-[14px] bg-bg-secondary/90 backdrop-blur-xl border border-white/10 shadow-[0_4px_24px_rgba(0,0,0,0.4)] rounded-2xl ml-4"
              >
                {t('commandPalette.open')}
              </TooltipContent>
            </TooltipPortal>
          </Tooltip>

          {/* Discover servers */}
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="w-[48px] h-[48px] rounded-2xl bg-white/5 hover:bg-white/10 text-text-muted hover:text-primary transition-all bouncy"
                onClick={() => navigate({ to: '/discover' })}
              >
                <Compass size={22} className="opacity-80" />
              </Button>
            </TooltipTrigger>
            <TooltipPortal>
              <TooltipContent
                side="right"
                className="z-[100] font-bold px-3 py-1.5 text-[14px] bg-bg-secondary/90 backdrop-blur-xl border border-white/10 shadow-[0_4px_24px_rgba(0,0,0,0.4)] rounded-2xl ml-4"
              >
                {t('server.discover')}
              </TooltipContent>
            </TooltipPortal>
          </Tooltip>
        </div>

        <Modal open={showDmPicker} onClose={() => setShowDmPicker(false)}>
          <ModalContent maxWidth="max-w-sm" className="h-[560px]">
            <ModalHeader
              overline={t('server.addDm')}
              icon={<MessageCircle size={18} strokeWidth={2.5} />}
              title={t('server.addDm')}
              closeLabel={t('common.close')}
            />
            <ModalBody className="min-h-0 flex-1 p-0">
              <UnifiedContactSidebar
                activeDirectChannelId={activeChannelId ?? null}
                filterMode="all"
                onSelectChannel={(id) => {
                  setShowDmPicker(false)
                  handleSelectDirectChannel(id)
                }}
                onStartChatWithUser={async (userId) => {
                  const data = await fetchApi<{ id: string }>('/api/channels/dm', {
                    method: 'POST',
                    body: JSON.stringify({ userId }),
                  })
                  queryClient.invalidateQueries({ queryKey: ['direct-channels'] })
                  setShowDmPicker(false)
                  handleSelectDirectChannel(data.id)
                }}
              />
            </ModalBody>
          </ModalContent>
        </Modal>

        {/* Simple create dialog */}
        <Modal open={showCreate} onClose={() => setShowCreate(false)}>
          <ModalContent maxWidth="max-w-sm">
            <ModalHeader
              overline={t('server.createServer')}
              icon={<Plus size={18} strokeWidth={2.6} />}
              title={t('server.createServer')}
              closeLabel={t('common.close')}
            />
            <ModalBody className="space-y-5 py-5">
              <Input
                type="text"
                ref={createServerNameInputRef}
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => {
                  if (
                    e.key === 'Enter' &&
                    !e.shiftKey &&
                    !e.nativeEvent.isComposing &&
                    e.keyCode !== 229 &&
                    newName.trim()
                  ) {
                    e.preventDefault()
                    createServer.mutate({ name: newName.trim(), isPublic })
                  }
                }}
                placeholder={t('server.serverName')}
                className="w-full rounded-2xl px-5 py-3.5 font-bold"
              />
              {/* Public/Private toggle */}
              <div className="flex items-center justify-between p-4 bg-bg-tertiary/50 rounded-2xl border border-border-subtle">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-2xl bg-bg-tertiary/50 flex items-center justify-center shadow-inner">
                    {isPublic ? (
                      <Globe size={16} className="text-text-primary" />
                    ) : (
                      <Lock size={16} className="text-text-primary" />
                    )}
                  </div>
                  <div>
                    <div className="text-text-primary font-bold text-sm">
                      {isPublic ? t('server.publicServer') : t('server.privateServer')}
                    </div>
                    <div className="text-text-muted text-xs font-bold opacity-60">
                      {isPublic ? t('server.publicServerDesc') : t('server.privateServerDesc')}
                    </div>
                  </div>
                </div>
                <Switch checked={isPublic} onCheckedChange={setIsPublic} />
              </div>
            </ModalBody>
            <ModalFooter>
              <ModalButtonGroup>
                <Button
                  variant="ghost"
                  onClick={() => setShowCreate(false)}
                  className="uppercase tracking-widest font-black"
                >
                  {t('common.cancel')}
                </Button>
                <Button
                  variant="primary"
                  onClick={() =>
                    newName.trim() && createServer.mutate({ name: newName.trim(), isPublic })
                  }
                  disabled={!newName.trim() || createServer.isPending}
                  loading={createServer.isPending}
                  className="uppercase tracking-widest font-black"
                >
                  {t('common.create')}
                </Button>
              </ModalButtonGroup>
            </ModalFooter>
          </ModalContent>
        </Modal>

        {/* Join server dialog */}
        <Modal open={showJoin} onClose={() => setShowJoin(false)}>
          <ModalContent maxWidth="max-w-sm">
            <ModalHeader
              overline={t('server.joinServer')}
              icon={<UserPlus size={18} strokeWidth={2.4} />}
              title={t('server.joinServer')}
              subtitle={t('server.joinServerDesc')}
              closeLabel={t('common.close')}
            />
            <ModalBody className="space-y-4 py-5">
              <Input
                type="text"
                value={joinCode}
                onChange={(e) => setJoinCode(e.target.value)}
                onKeyDown={(e) => {
                  if (
                    e.key === 'Enter' &&
                    !e.shiftKey &&
                    !e.nativeEvent.isComposing &&
                    e.keyCode !== 229 &&
                    joinCode.trim().length === 8
                  ) {
                    e.preventDefault()
                    joinServer.mutate(joinCode.trim())
                  }
                }}
                placeholder={t('server.inviteCodePlaceholder')}
                maxLength={8}
                className="w-full rounded-2xl px-5 py-3.5 font-mono text-center text-lg tracking-widest"
              />
            </ModalBody>
            <ModalFooter>
              <ModalButtonGroup>
                <Button
                  variant="ghost"
                  onClick={() => setShowJoin(false)}
                  className="uppercase tracking-widest font-black"
                >
                  {t('common.cancel')}
                </Button>
                <Button
                  variant="primary"
                  onClick={() => joinCode.trim() && joinServer.mutate(joinCode.trim())}
                  disabled={joinCode.trim().length !== 8 || joinServer.isPending}
                  loading={joinServer.isPending}
                  className="uppercase tracking-widest font-black"
                >
                  {t('server.joinButton')}
                </Button>
              </ModalButtonGroup>
            </ModalFooter>
          </ModalContent>
        </Modal>

        {inviteServerId && (
          <InvitePanel
            serverId={inviteServerId}
            initialTab="members"
            onClose={() => setInviteServerId(null)}
          />
        )}

        <ServerSettingsModal
          open={Boolean(settingsServerForModal && settingsServerSlug)}
          onClose={() => setSettingsServerId(null)}
          server={settingsServerForModal}
          serverSlug={settingsServerSlug}
        />

        {/* Server context menu */}
        {contextMenu && (
          <ContextMenu
            x={contextMenu.x}
            y={contextMenu.y}
            onClose={closeContextMenu}
            groups={[
              {
                items: [
                  {
                    icon: UserPlus,
                    label: t('server.inviteMembers'),
                    onClick: () => setInviteServerId(contextMenu.server.server.id),
                  },
                ],
              },
              {
                items: [
                  {
                    icon: copiedId ? Check : Copy,
                    label: copiedId ? t('common.copied') : t('server.copyServerId'),
                    onClick: async () => {
                      const didCopy = await copyToClipboard(contextMenu.server.server.id, {
                        successMessage: t('common.copied'),
                        errorMessage: t('chat.copyFailed'),
                      })
                      if (didCopy) {
                        setCopiedId(true)
                        setTimeout(() => setCopiedId(false), 2000)
                      }
                    },
                  },
                ],
              },
              ...(user?.id === contextMenu.server.server.ownerId
                ? [
                    {
                      items: [
                        {
                          icon: Settings,
                          label: t('channel.serverSettings'),
                          onClick: () => setSettingsServerId(contextMenu.server.server.id),
                        },
                        {
                          icon: Trash2,
                          label: t('server.deleteServer'),
                          danger: true,
                          disabled: deleteServer.isPending,
                          onClick: async () => {
                            const server = contextMenu.server.server
                            const ok = await useConfirmStore.getState().confirm({
                              title: t('server.deleteServer'),
                              message: t('server.deleteServerConfirm'),
                            })
                            if (ok) deleteServer.mutate(server.id)
                          },
                        },
                      ],
                    },
                  ]
                : []),
              ...(user?.id !== contextMenu.server.server.ownerId
                ? [
                    {
                      items: [
                        {
                          icon: LogOut,
                          label: t('server.leaveServer'),
                          danger: true,
                          onClick: async () => {
                            const name = contextMenu.server.server.name
                            const ok = await useConfirmStore.getState().confirm({
                              title: t('server.leaveServer'),
                              message: t('server.leaveConfirm', { name }),
                            })
                            if (ok) {
                              leaveServer.mutate(contextMenu.server.server.id)
                            }
                          },
                        },
                      ],
                    },
                  ]
                : []),
            ]}
          />
        )}
      </GlassPanel>
    </TooltipProvider>
  )
}
