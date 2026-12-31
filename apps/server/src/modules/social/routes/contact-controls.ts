import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../../bootstrap/services'

const id = z
  .string()
  .uuid()
  .transform((value) => value.toLowerCase())
const pair = z.object({ userId: id })
const page = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict()
export function createContactControls(container: AppContainer) {
  const handler = new Hono()
  handler.get('/blocked', zValidator('query', page), async (c) => {
    const { limit, offset } = c.req.valid('query')
    return c.json(
      await container
        .resolve('friendshipService')
        .blocked(c.get('platformAccount')!.userId, limit, offset),
    )
  })
  for (const method of ['PUT', 'DELETE'] as const) {
    handler.on(method, '/blocked/:userId', zValidator('param', pair), async (c) => {
      const actor = c.get('platformAccount')!.userId
      await container
        .resolve('friendshipService')
        .setBlock(actor, c.req.valid('param').userId, method === 'PUT')
      return c.json({ ok: true })
    })
  }
  handler.delete('/sent/:id', zValidator('param', z.object({ id })), async (c) => {
    await container
      .resolve('friendshipService')
      .cancelSent(c.get('platformAccount')!.userId, c.req.valid('param').id)
    return c.json({ ok: true })
  })
  return handler
}
