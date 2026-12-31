import type { AppContainer } from '../../bootstrap/services'
import { createActorContext } from '../../security/actor-context'
import { adminPage, adminPagination } from './shared'
import type { Hono } from 'hono'

export function registerAdminPasswordAudit(adminHandler: Hono, container: AppContainer) {
  // ── Password Change Logs ───────────────────────────
  adminHandler.get('/password-logs', async (c) => {
    const adminUseCase = container.resolve('adminUseCase')
    const { limit, offset } = adminPagination(c)
    const userId = c.req.query('userId')

    const logs = await adminUseCase.getPasswordLogs({
      ctx: createActorContext(c.get('actor')),
      limit,
      offset,
      userId: userId ?? undefined,
    })

    return c.json(adminPage(logs.items, logs.total, limit, offset))
  })
}
