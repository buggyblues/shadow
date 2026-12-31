import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import type { AppContainer } from '../../../bootstrap/services'
import { createActorContext } from '../../../security/actor-context'
import { resolveDisplayMediaUrl } from './shared'
import { channelTools } from './tools'
import type { Hono } from 'hono'

const reviewJoinRequestSchema = z.object({
  status: z.enum(['approved', 'rejected']),
})
export function registerChannelJoinRequests(channelHandler: Hono, container: AppContainer) {
  const { requireServerChannel, getAccessStatus } = channelTools(container)

  // GET /api/channels/:id/members — returns channel members with full user info
  channelHandler.get('/channels/:id/members', async (c) => {
    const channelService = container.resolve('channelService')
    const mediaService = container.resolve('mediaService')
    const id = c.req.param('id')
    const userId = c.get('user').userId
    const channel = await channelService.getById(id)
    const access = await getAccessStatus(id, userId)
    if (!access.canAccess) {
      return c.json({ ok: false, error: 'Not a member of this channel' }, 403)
    }
    const members = await channelService.getChannelMembers(id, channel.serverId)
    const signedMembers = await Promise.all(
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
    )
    return c.json(signedMembers)
  })

  // POST /api/channels/:id/join-requests — request approval to enter a private channel
  channelHandler.post('/channels/:id/join-requests', async (c) => {
    const id = c.req.param('id')
    const userId = c.get('user').userId
    const access = await getAccessStatus(id, userId)

    requireServerChannel(access.channel)
    if (access.channel.isShopSupport)
      return c.json({ ok: false, error: 'SUPPORT_CHANNEL_MANAGED' }, 403)
    if (access.channel.isArchived) return c.json({ ok: false, error: 'Channel is archived' }, 409)
    if (!access.isServerMember) {
      return c.json({ ok: false, error: 'Join the server before requesting this channel' }, 403)
    }
    if (!access.channel.isPrivate) {
      if (!access.isChannelMember) {
        const channelUseCase = container.resolve('channelUseCase')
        await channelUseCase.requestChannelAccess({
          ctx: createActorContext(c.get('actor'), { route: c.req.path }),
          channelId: id,
          isPrivate: false,
        })
      }
      return c.json(
        { ok: true, status: 'approved' },
        c.get('firstPartyBusiness') || access.isChannelMember ? 200 : 201,
      )
    }
    if (access.canAccess) return c.json({ ok: true, status: 'approved' })
    const channelUseCase = container.resolve('channelUseCase')
    const result = await channelUseCase.requestChannelAccess({
      ctx: createActorContext(c.get('actor'), { route: c.req.path }),
      channelId: id,
      isPrivate: true,
    })

    return c.json(
      { ok: true, status: 'pending', requestId: result.requestId },
      c.get('firstPartyBusiness') ? 200 : 202,
    )
  })

  // PATCH /api/channel-join-requests/:requestId — approve/reject a private-channel request
  channelHandler.patch(
    '/channel-join-requests/:requestId',
    zValidator('json', reviewJoinRequestSchema),
    async (c) => {
      const requestId = c.req.param('requestId')
      const { status } = c.req.valid('json')

      const channelUseCase = container.resolve('channelUseCase')
      const result = await channelUseCase.reviewChannelJoinRequest({
        ctx: createActorContext(c.get('actor'), { route: c.req.path }),
        requestId,
        status,
      })

      if (result.approved) {
        try {
          container.resolve('io').to(`user:${result.userId}`).emit('channel:member-added', {
            channelId: result.channel.id,
            serverId: result.serverId,
          })
        } catch {
          /* best-effort membership refresh */
        }
      }

      return c.json({ ok: true, request: result.request })
    },
  )
}
