import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../../bootstrap/services'
import { authMiddleware } from '../../../middleware/auth.middleware'
import { createRateLimitMiddleware } from '../../../middleware/rate-limit.middleware'

export function createFriendshipHandler(container: AppContainer) {
  const handler = new Hono()

  handler.use('*', authMiddleware)

  handler.get(
    '/search',
    createRateLimitMiddleware({
      namespace: 'friend-search',
      windowMs: 60000,
      limit: 60,
      keyGenerator: (c) => c.get('user').userId,
    }),
    zValidator('query', z.object({ q: z.string().trim().min(1).max(65) })),
    async (c) =>
      c.json(
        await container
          .resolve('friendshipService')
          .suggestions(c.get('user').userId, c.req.valid('query').q),
      ),
  )

  handler.post(
    '/request',
    zValidator('json', z.object({ userId: z.string().uuid() }).strict()),
    async (c) => {
      const friendshipService = container.resolve('friendshipService')
      const user = c.get('user')
      const result = await friendshipService.sendRequest(user.userId, c.req.valid('json').userId)
      // Address the committed request, never a second mutable username lookup.
      try {
        if (result?.status === 'pending') {
          container.resolve('io').to(`user:${result.addresseeId}`).emit('friend:request', result)
        } else if (result?.status === 'accepted') {
          container.resolve('io').to(`user:${result.requesterId}`).emit('friend:accepted', result)
        }
      } catch {
        /* friend request event failed, non-critical */
      }

      return c.json(result, 201)
    },
  )

  // POST /api/friends/:id/accept — Accept a pending request
  handler.post('/:id/accept', async (c) => {
    const friendshipService = container.resolve('friendshipService')
    const user = c.get('user')
    const id = c.req.param('id')
    const result = await friendshipService.acceptRequest(user.userId, id)

    // Notify the requester that their friend request was accepted
    try {
      const io = container.resolve('io')
      if (result?.requesterId) {
        io.to(`user:${result.requesterId}`).emit('friend:accepted', result)
      }
    } catch {
      /* non-critical */
    }

    return c.json(result)
  })

  // POST /api/friends/:id/reject — Reject a pending request
  handler.post('/:id/reject', async (c) => {
    const friendshipService = container.resolve('friendshipService')
    const user = c.get('user')
    const id = c.req.param('id')
    await friendshipService.rejectRequest(user.userId, id)
    return c.json({ ok: true })
  })

  // DELETE /api/friends/:id — Remove friend
  handler.delete('/:id', async (c) => {
    const friendshipService = container.resolve('friendshipService')
    const user = c.get('user')
    const id = c.req.param('id')
    await friendshipService.removeFriend(user.userId, id)
    return c.json({ ok: true })
  })

  // GET /api/friends — List all friends
  handler.get('/', async (c) => {
    const friendshipService = container.resolve('friendshipService')
    const user = c.get('user')
    const friends = await friendshipService.getFriends(user.userId)
    return c.json(friends)
  })

  // GET /api/friends/pending — List pending received requests
  handler.get('/pending', async (c) => {
    const friendshipService = container.resolve('friendshipService')
    const user = c.get('user')
    const pending = await friendshipService.getPendingReceived(user.userId)
    return c.json(pending)
  })

  // GET /api/friends/sent — List pending sent requests
  handler.get('/sent', async (c) => {
    const friendshipService = container.resolve('friendshipService')
    const user = c.get('user')
    const sent = await friendshipService.getPendingSent(user.userId)
    return c.json(sent)
  })

  return handler
}
