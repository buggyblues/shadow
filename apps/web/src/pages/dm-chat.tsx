import { useNavigate, useParams } from '@tanstack/react-router'
import { useLayoutEffect } from 'react'
import { ChatArea } from '../components/chat/chat-area'
import { joinChannel, leaveChannel } from '../lib/socket'
import { useChatStore } from '../stores/chat.store'

export function DirectChatView({
  channelId,
  onBack,
  preserveServerContext = false,
  barePanel = false,
}: {
  channelId: string
  onBack?: () => void
  preserveServerContext?: boolean
  barePanel?: boolean
}) {
  useLayoutEffect(() => {
    const store = useChatStore.getState()
    const previousChannelId = store.activeChannelId
    const previousServerId = store.activeServerId

    if (!preserveServerContext && previousChannelId && previousChannelId !== channelId) {
      leaveChannel(previousChannelId)
    }

    if (!preserveServerContext) store.setActiveServer(null)
    store.setActiveChannel(channelId)
    joinChannel(channelId)

    return () => {
      leaveChannel(channelId)
      const latest = useChatStore.getState()
      if (latest.activeChannelId === channelId) {
        latest.setActiveChannel(previousChannelId)
        if (previousChannelId) joinChannel(previousChannelId)
      }
      if (!preserveServerContext) latest.setActiveServer(previousServerId)
    }
  }, [channelId, preserveServerContext])

  return <ChatArea key={channelId} onBack={onBack} showMemberToggle={false} barePanel={barePanel} />
}

export function DirectChatRoute() {
  const { dmChannelId } = useParams({ strict: false }) as { dmChannelId: string }
  const navigate = useNavigate()

  return <DirectChatView channelId={dmChannelId} onBack={() => navigate({ to: '/settings/dm' })} />
}

export const DirectChatPage = DirectChatRoute
