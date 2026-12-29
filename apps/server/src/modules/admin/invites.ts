import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import type { AppContainer } from '../../bootstrap/services'
import { createActorContext } from '../../security/actor-context'
import { adminPage, adminPagination } from './shared'
import type { Hono } from 'hono'

export function registerAdminInvites(adminHandler: Hono, container: AppContainer) {
  // ── Invite Codes ──────────────────────────────────
  adminHandler.get('/invite-codes', async (c) => {
    const adminUseCase = container.resolve('adminUseCase')
    const { limit, offset } = adminPagination(c)
    const codes = await adminUseCase.getInviteCodes({
      ctx: createActorContext(c.get('actor')),
      limit,
      offset,
    })
    const inviteCodeDao = container.resolve('inviteCodeDao')
    return c.json(adminPage(codes, await inviteCodeDao.count(), limit, offset))
  })

  adminHandler.post(
    '/invite-codes',
    zValidator(
      'json',
      z.object({
        count: z.number().min(1).max(100).default(1),
        note: z.string().max(200).optional(),
      }),
    ),
    async (c) => {
      const adminUseCase = container.resolve('adminUseCase')
      const { count, note } = c.req.valid('json')
      const codes = await adminUseCase.createInviteCodes({
        ctx: createActorContext(c.get('actor')),
        count,
        note,
      })
      return c.json(codes, 201)
    },
  )

  adminHandler.delete('/invite-codes/:id', async (c) => {
    const adminUseCase = container.resolve('adminUseCase')
    const id = c.req.param('id')
    await adminUseCase.deleteInviteCode({
      ctx: createActorContext(c.get('actor')),
      id,
    })
    return c.json({ ok: true })
  })

  adminHandler.patch('/invite-codes/:id/deactivate', async (c) => {
    const adminUseCase = container.resolve('adminUseCase')
    const id = c.req.param('id')
    const code = await adminUseCase.deactivateInviteCode({
      ctx: createActorContext(c.get('actor')),
      id,
    })
    return c.json(code)
  })
}
