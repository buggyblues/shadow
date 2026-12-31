import type { AppContainer } from '../../../bootstrap/services'
import { resolveDisplayMediaUrl } from './shared'
import { channelTools } from './tools'
import type { Hono } from 'hono'

export function registerChannelBootstrap(channelHandler: Hono, container: AppContainer) {
  const {
    getAccessStatus,
    publicAccessStatus,
    getSlashCommandsForChannel,
    getSlashCommandsForServerMembers,
  } = channelTools(container)

  // GET /api/channels/:id/bootstrap — aggregate first-paint channel data for chat routes.
  channelHandler.get('/channels/:id/bootstrap', async (c) => {
    const channelService = container.resolve('channelService')
    const serverService = container.resolve('serverService')
    const messageService = container.resolve('messageService')
    const mediaService = container.resolve('mediaService')
    const id = c.req.param('id')
    const userId = c.get('user').userId
    const limit = Math.min(Math.max(Number(c.req.query('messagesLimit') ?? '50') || 50, 1), 100)
    const locale = c.req.query('locale') ?? c.req.header('accept-language')?.split(',')[0]
    const access = await getAccessStatus(id, userId)

    if (!access.canAccess) {
      if (access.channel.kind === 'server' && access.channel.serverId && access.isServerMember) {
        const spaceAppService = container.resolve('spaceAppService')
        const actor = c.get('actor')
        const server = await serverService.getById(access.channel.serverId)
        const [channels, appSummaries] = await Promise.all([
          channelService.getByServerIdForUser(access.channel.serverId, actor, {
            serverMember: access.serverMember,
          }),
          spaceAppService.listSummaries(access.channel.serverId, actor, {
            locale,
            serverMember: access.serverMember,
          }),
        ])
        return c.json({
          access: publicAccessStatus(access),
          channel: access.channel,
          server: {
            ...server,
            iconUrl: await resolveDisplayMediaUrl(mediaService, server.iconUrl, {
              variant: 'avatar',
            }),
            bannerUrl: await resolveDisplayMediaUrl(mediaService, server.bannerUrl, {
              variant: 'banner',
            }),
          },
          channels,
          appSummaries,
          members: [],
          messages: { messages: [], hasMore: false },
          slashCommands: { commands: [] },
        })
      }

      return c.json({
        access: publicAccessStatus(access),
        channel: access.channel,
        server: null,
        channels: [],
        appSummaries: [],
        members: [],
        messages: { messages: [], hasMore: false },
        slashCommands: { commands: [] },
      })
    }

    const channel =
      access.channel.kind === 'dm'
        ? await channelService.getDirectChannelById(id, userId)
        : await channelService.getById(id)

    if (access.channel.kind !== 'server' || !access.channel.serverId) {
      const [messages, slashCommands] = await Promise.all([
        messageService.getByChannelId(id, limit, undefined, userId),
        getSlashCommandsForChannel(id, userId),
      ])
      return c.json({
        access: publicAccessStatus(access),
        channel,
        server: null,
        channels: [],
        appSummaries: [],
        members: [],
        messages,
        slashCommands,
      })
    }

    const serverId = access.channel.serverId
    const actor = c.get('actor')
    const spaceAppService = container.resolve('spaceAppService')
    const serverMembersPromise = serverService.getMembers(serverId)
    const membersPromise = serverMembersPromise.then((serverMembers) =>
      channelService.getChannelMembers(id, serverId, {
        channel: access.channel,
        serverMembers,
      }),
    )
    const [messages, server, channels, members, appSummaries] = await Promise.all([
      messageService.getByChannelId(id, limit, undefined, userId),
      serverService.getById(serverId),
      channelService.getByServerIdForUser(serverId, actor, {
        serverMember: access.serverMember,
      }),
      membersPromise,
      spaceAppService.listSummaries(serverId, actor, {
        locale,
        serverMember: access.serverMember,
      }),
    ])
    const [slashCommands, signedMembers, serverIconUrl, serverBannerUrl] = await Promise.all([
      getSlashCommandsForServerMembers(members),
      Promise.all(
        members.map(async (member) => ({
          ...member,
          user: member.user
            ? {
                ...member.user,
                avatarUrl: await resolveDisplayMediaUrl(mediaService, member.user.avatarUrl, {
                  variant: 'avatar',
                }),
              }
            : null,
        })),
      ),
      resolveDisplayMediaUrl(mediaService, server.iconUrl, { variant: 'avatar' }),
      resolveDisplayMediaUrl(mediaService, server.bannerUrl, {
        variant: 'banner',
      }),
    ])

    return c.json({
      access: publicAccessStatus(access),
      channel,
      server: {
        ...server,
        iconUrl: serverIconUrl,
        bannerUrl: serverBannerUrl,
      },
      channels,
      appSummaries,
      members: signedMembers,
      messages,
      slashCommands,
    })
  })
}
