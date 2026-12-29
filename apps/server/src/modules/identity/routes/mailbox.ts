import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../../bootstrap/services'
import { authMiddleware } from '../../../middleware/auth.middleware'
import { sessionActor } from '../../../security/actor'

export function createMailboxHandler(container: AppContainer) {
  const h = new Hono()
  h.use('*', authMiddleware)
  h.get('/', async (c) =>
    c.json(await container.resolve('mailboxService').state(sessionActor(c.get('actor')).userId)),
  )
  h.post(
    '/verification',
    zValidator('json', z.object({ locale: z.string().max(24).optional() }).strict()),
    async (c) =>
      c.json(
        await container
          .resolve('mailboxService')
          .start(sessionActor(c.get('actor')).userId, c.req.valid('json').locale),
        202,
      ),
  )
  h.post(
    '/verify',
    zValidator('json', z.object({ code: z.string().regex(/^[0-9]{6}$/) }).strict()),
    async (c) =>
      c.json(
        await container
          .resolve('mailboxService')
          .verify(sessionActor(c.get('actor')).userId, c.req.valid('json').code),
      ),
  )
  h.put(
    '/preferences',
    zValidator('json', z.object({ receiptEmail: z.boolean() }).strict()),
    async (c) =>
      c.json(
        await container
          .resolve('mailboxService')
          .preferences(sessionActor(c.get('actor')).userId, c.req.valid('json').receiptEmail),
      ),
  )
  return h
}
