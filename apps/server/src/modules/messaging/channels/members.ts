import { z } from 'zod'
import { zValidator } from '@hono/zod-validator'
import type { AppContainer } from '../../../bootstrap/services'
import { createActorContext } from '../../../security/actor-context'
import { resolveDisplayMediaUrl } from './shared'
import { channelTools } from './tools'
import type { Hono } from 'hono'

export function registerChannelMembers(channelHandler: Hono, container: AppContainer) {
  const { requireServerChannel } = channelTools(container)

  // POST /api/channels/:id/members — add a user (typically a bot) to a channel
  channelHandler.post(
    '/channels/:id/members',
    zValidator('json', z.object({ userId: z.string().uuid().optional() })),
    async (c) => {
      const serverDao = container.resolve('serverDao')
      const channelMemberDao = container.resolve('channelMemberDao')
      const mediaService = container.resolve('mediaService')
      const id = c.req.param('id')
      const body = c.req.valid('json')
      const requesterId = c.get('user').userId

      const targetUserId = body.userId ?? requesterId

      // Make sure channel exists
      const channelService = container.resolve('channelService')
      const channel = await channelService.getById(id)
      const serverId = requireServerChannel(channel)
      if (channel.isShopSupport) return c.json({ ok: false, error: 'SUPPORT_CHANNEL_MANAGED' }, 403)

      const requesterServerMember = await serverDao.getMember(serverId, requesterId)
      if (!requesterServerMember) {
        return c.json({ ok: false, error: 'Not a member of this server' }, 403)
      }
      const isSelfJoin = requesterId === targetUserId
      const requesterInChannel = await channelMemberDao.get(id, requesterId)
      const requesterCanManageChannel =
        requesterServerMember.role === 'owner' || requesterServerMember.role === 'admin'

      if (channel.isArchived) return c.json({ ok: false, error: 'Channel is archived' }, 409)
      if (isSelfJoin) {
        if (requesterInChannel) return c.json({ ok: true, status: 'approved' })
        // Self-join to a private channel creates an approval request instead of bypassing the wall.
        if (channel.isPrivate) {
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
        }
      } else {
        // Inviting others requires inviter already in channel
        if (!requesterInChannel && !requesterCanManageChannel) {
          return c.json({ ok: false, error: 'Only channel members can invite others' }, 403)
        }
      }

      const channelUseCase = container.resolve('channelUseCase')
      await channelUseCase.addChannelMember({
        ctx: createActorContext(c.get('actor'), { route: c.req.path }),
        channelId: id,
        targetUserId,
      })

      // Broadcast member:joined to the channel
      try {
        const io = container.resolve('io')
        const userDao = container.resolve('userDao')
        const targetUser = await userDao.findById(targetUserId)
        if (targetUser) {
          const payload = {
            serverId,
            channelId: id,
            userId: targetUserId,
            username: targetUser.username ?? 'unknown',
            displayName: targetUser.displayName ?? targetUser.username ?? 'unknown',
            avatarUrl: await resolveDisplayMediaUrl(mediaService, targetUser.avatarUrl, {
              variant: 'avatar',
            }),
            isBot: targetUser.isBot ?? false,
          }
          io.to(`channel:${id}`).emit('member:joined', payload)
          if (targetUser.isBot) {
            io.to(`channel:${id}`).emit('channel:slash-commands-updated', {
              channelId: id,
              serverId,
              botUserId: targetUserId,
            })
          }
          // Notify the user directly so they can join the channel room
          io.to(`user:${targetUserId}`).emit('channel:member-added', {
            channelId: id,
            serverId,
          })
          if (targetUser.isBot) {
            const agentDao = container.resolve('agentDao')
            const agent = await agentDao.findByUserId(targetUserId)
            if (agent) {
              io.to(`user:${targetUserId}`).emit('bot:policy-changed', {
                botId: agent.id,
                serverId,
                channelId: id,
              })
            }
          }
        }
      } catch {
        /* non-critical */
      }

      return c.json({ ok: true, status: 'approved' }, c.get('firstPartyBusiness') ? 200 : 201)
    },
  )

  // DELETE /api/channels/:id/members/:userId — remove a user from a channel
  channelHandler.delete('/channels/:id/members/:userId', async (c) => {
    const channelService = container.resolve('channelService')
    const id = c.req.param('id')
    const targetUserId = c.req.param('userId')

    // Make sure channel exists
    const channel = await channelService.getById(id)

    requireServerChannel(channel)
    if (channel.isShopSupport) return c.json({ ok: false, error: 'SUPPORT_CHANNEL_MANAGED' }, 403)
    // Remove member
    await channelService.removeMember(id, targetUserId, c.get('actor'))

    // Broadcast member:left to the channel
    try {
      const io = container.resolve('io')
      io.to(`channel:${id}`).emit('member:left', {
        serverId: channel.serverId,
        channelId: id,
        userId: targetUserId,
      })
      // Notify the user to leave the channel room
      io.to(`user:${targetUserId}`).emit('channel:member-removed', {
        channelId: id,
        serverId: channel.serverId,
      })
      const agentDao = container.resolve('agentDao')
      const agent = await agentDao.findByUserId(targetUserId)
      if (agent) {
        io.to(`user:${targetUserId}`).emit('bot:policy-changed', {
          botId: agent.id,
          serverId: channel.serverId,
          channelId: id,
        })
      }
    } catch {
      /* non-critical */
    }

    return c.json({ ok: true })
  })
}
