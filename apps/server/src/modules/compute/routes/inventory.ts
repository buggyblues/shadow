import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../../bootstrap/services'
import { listResources, resourceKinds } from '../resource-catalog'

const query = z
  .object({
    kind: z.enum(resourceKinds).optional(),
    cursor: z
      .string()
      .min(1)
      .max(220)
      .regex(/^[a-z0-9:_-]+$/)
      .optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict()
export function createResourceDirectory(container: AppContainer) {
  const app = new Hono()
  app.get('/resources', zValidator('query', query), async (c) => {
    return c.json(
      await listResources(container.resolve('db'), c.get('user').userId, c.req.valid('query')),
    )
  })
  return app
}
