import { pageQuery } from '../../../lib/economy-input'
import { sessionActor } from '../../../security/actor'
import { randomBytes } from 'node:crypto'
import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../../bootstrap/services'
import { authMiddleware } from '../../../middleware/auth.middleware'
import { createActorContext } from '../../../security/actor-context'

function generateCode(length = 8): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const bytes = randomBytes(length)
  let code = ''
  for (let i = 0; i < length; i++) {
    code += chars.charAt(bytes[i]! % chars.length)
  }
  return code
}

export function createInviteHandler(container: AppContainer) {
  const handler = new Hono()

  handler.use('*', authMiddleware)

  // List current user's invite codes (with usage info)
  handler.get('/', zValidator('query', pageQuery.partial()), async (c) => {
    const inviteUseCase = container.resolve('inviteUseCase')
    const codes = await inviteUseCase.findMyCodes({
      ...c.req.valid('query'),
      ctx: createActorContext(c.get('actor')),
    })
    return c.json(codes)
  })

  // Active members may create up to five codes in one request.
  handler.post(
    '/',
    zValidator(
      'json',
      z.object({
        count: z.number().int().min(1).max(5).default(1),
        note: z.string().max(200).optional(),
      }),
    ),
    async (c) => {
      const inviteUseCase = container.resolve('inviteUseCase')
      const membershipService = container.resolve('membershipService')
      const user = sessionActor(c.get('actor'))
      const { count, note } = c.req.valid('json')
      await membershipService.requireMember(user.userId, 'invite:create')
      const codes = await inviteUseCase.createCodes({
        ctx: createActorContext(user),
        codes: Array.from({ length: count }, () => generateCode()),
        note,
      })
      return c.json(codes, 201)
    },
  )

  // Deactivate own invite code
  handler.patch(
    '/:id/deactivate',
    zValidator('param', z.object({ id: z.string().uuid() })),
    async (c) => {
      const inviteUseCase = container.resolve('inviteUseCase')
      const { id } = c.req.valid('param')
      const code = await inviteUseCase.deactivateCode({
        ctx: createActorContext(c.get('actor')),
        id,
      })
      return c.json(code)
    },
  )

  // Delete own invite code
  handler.delete('/:id', zValidator('param', z.object({ id: z.string().uuid() })), async (c) => {
    const inviteUseCase = container.resolve('inviteUseCase')
    const { id } = c.req.valid('param')
    await inviteUseCase.deleteCode({
      ctx: createActorContext(c.get('actor')),
      id,
    })
    return c.json({ ok: true })
  })

  return handler
}
