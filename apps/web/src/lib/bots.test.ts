import { expect, it, vi } from 'vitest'
import { fetchApi } from './api'
import {
  availableBots,
  ownedBots,
  allowBotInSpace,
  installBots,
  channelPolicy,
  changeChannelPolicy,
} from './bots'
import { hubDestination } from './notification-center'

vi.mock('./api', () => ({ fetchApi: vi.fn() }))

it('uses management ids for Space installation, preserves visibility and writes only the selected policy', async () => {
  const botId = crypto.randomUUID()
  const serverId = crypto.randomUUID()
  const channelId = crypto.randomUUID()
  const previous = crypto.randomUUID()
  const target = crypto.randomUUID()
  vi.mocked(fetchApi).mockResolvedValueOnce([
    {
      id: botId,
      userId: crypto.randomUUID(),
      config: { botMode: 'private', allowedServerIds: [previous] },
    },
  ])
  const [bot] = await ownedBots()
  await availableBots()
  await allowBotInSpace(bot!, serverId)
  await installBots(serverId, [botId])
  await channelPolicy(botId, channelId)
  const policy = {
    serverId,
    channelId,
    mentionOnly: false,
    config: { replyToUsers: [target], replyToBots: false },
  }
  await changeChannelPolicy({ botId, policy })
  expect(
    vi
      .mocked(fetchApi)
      .mock.calls.map(([url, init]) => [
        init?.method ?? 'GET',
        url,
        init?.body && JSON.parse(String(init.body)),
      ]),
  ).toEqual([
    ['GET', '/api/bots', undefined],
    ['GET', '/api/bots?includeRentals=true', undefined],
    ['PATCH', '/api/bots/' + botId, { allowedServerIds: [previous, serverId] }],
    ['POST', '/api/servers/' + serverId + '/bots', { botIds: [botId] }],
    ['GET', '/api/bots/' + botId + '/policies/effective/' + channelId, undefined],
    ['PATCH', '/api/bots/' + botId + '/policies', { policies: [policy] }],
  ])
})

it('opens project invitations through the trusted Hub without granting access', () => {
  expect(
    hubDestination(
      { type: 'projectInvitation', projectId: 'P', invitationId: 'I' },
      'shadow.example',
    ),
  ).toBe('https://hub.ninoid.com/cloud?notifications=1')
})
