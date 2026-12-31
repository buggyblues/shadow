import type { ShadowBotView } from '@shadowob/sdk'
import type { BusinessBotPolicy, BusinessBotPolicyPatch } from '@shadowob/sdk/platform'
import { fetchApi } from './api'

export type OwnedBot = ShadowBotView & { isListed: boolean; isRented: boolean }
export const ownedBots = () => fetchApi<OwnedBot[]>('/api/bots')
export const availableBots = () => fetchApi<ShadowBotView[]>('/api/bots?includeRentals=true')

export const allowBotInSpace = (bot: ShadowBotView, serverId: string) =>
  fetchApi<ShadowBotView>(`/api/bots/${bot.id}`, {
    method: 'PATCH',
    body: JSON.stringify({
      allowedServerIds: [...new Set([...(bot.config.allowedServerIds ?? []), serverId])],
    }),
  })

export const installBots = (serverId: string, botIds: string[]) =>
  fetchApi<{ added: string[]; failed: Array<{ botId: string; error: string }> }>(
    `/api/servers/${encodeURIComponent(serverId)}/bots`,
    {
      method: 'POST',
      body: JSON.stringify({ botIds }),
    },
  )

export const channelPolicy = (botId: string, channelId: string) =>
  fetchApi<BusinessBotPolicy>(`/api/bots/${botId}/policies/effective/${channelId}`)

export type ChannelPolicyChange = { botId: string; policy: BusinessBotPolicyPatch }

export const changeChannelPolicy = ({ botId, policy }: ChannelPolicyChange) =>
  fetchApi(`/api/bots/${botId}/policies`, {
    method: 'PATCH',
    body: JSON.stringify({ policies: [policy] }),
  })
