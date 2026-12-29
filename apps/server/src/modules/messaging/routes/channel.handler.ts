import { Hono } from 'hono'
import type { AppContainer } from '../../../bootstrap/services'
import { authMiddleware } from '../../../middleware/auth.middleware'
import { registerChannelCommunity } from '../channels/community'
import { registerChannelDirect } from '../channels/direct'
import { registerChannelBootstrap } from '../channels/bootstrap'
import { registerChannelAccess } from '../channels/access'
import { registerChannelVoice } from '../channels/voice'
import { registerChannelJoinRequests } from '../channels/join-requests'
import { registerChannelSettings } from '../channels/settings'
import { registerChannelMembers } from '../channels/members'
import { registerChannelArchive } from '../channels/archive'
export function createChannelHandler(container: AppContainer) {
  const channelHandler = new Hono()

  channelHandler.use('*', authMiddleware)
  registerChannelCommunity(channelHandler, container)
  registerChannelDirect(channelHandler, container)
  registerChannelBootstrap(channelHandler, container)
  registerChannelAccess(channelHandler, container)
  registerChannelVoice(channelHandler, container)
  registerChannelJoinRequests(channelHandler, container)
  registerChannelSettings(channelHandler, container)
  registerChannelMembers(channelHandler, container)
  registerChannelArchive(channelHandler, container)
  return channelHandler
}
