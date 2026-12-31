import type { AppContainer } from '../../bootstrap/services'
import { createActorContext } from '../../security/actor-context'
import type { Hono } from 'hono'

export function registerAdminModeration(adminHandler: Hono, container: AppContainer) {
  // ── Messages ──────────────────────────────────────
  adminHandler.delete('/messages/:id', async (c) => {
    const adminUseCase = container.resolve('adminUseCase')
    const id = c.req.param('id')
    await adminUseCase.deleteMessage({
      ctx: createActorContext(c.get('actor')),
      messageId: id,
    })
    return c.json({ ok: true })
  })

  // ── Channels ──────────────────────────────────────
  adminHandler.delete('/channels/:id', async (c) => {
    const adminUseCase = container.resolve('adminUseCase')
    const id = c.req.param('id')
    await adminUseCase.deleteChannel({
      ctx: createActorContext(c.get('actor')),
      channelId: id,
    })
    return c.json({ ok: true })
  })
}
