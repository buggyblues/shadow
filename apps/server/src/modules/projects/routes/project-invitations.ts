import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import type { AppContainer } from '../../../bootstrap/services'
import {
  inviteToProject,
  listProjectInvitations,
  decideProjectInvitation,
} from '../services/project-invitations'
import { projectKey } from '../services/project-services'

export function createProjectInvitations(container: AppContainer) {
  const app = new Hono()
  const db = container.resolve('db')
  app.get(
    '/',
    zValidator(
      'query',
      z
        .object({
          direction: z.enum(['received', 'sent']).default('received'),
          projectId: projectKey.optional(),
          limit: z.coerce.number().int().positive().max(100).default(30),
          offset: z.coerce.number().int().min(0).max(1000000).default(0),
        })
        .strict(),
    ),
    async (c) =>
      c.json(
        await listProjectInvitations(db, c.get('platformAccount')!.userId, c.req.valid('query')),
      ),
  )
  app.post(
    '/',
    zValidator(
      'json',
      z
        .object({
          userId: z.string().uuid(),
          projectId: projectKey,
          clientId: z.string().uuid(),
        })
        .strict(),
    ),
    async (c) =>
      c.json(await inviteToProject(db, c.get('platformAccount')!, c.req.valid('json')), 201),
  )
  app.post(
    '/:id/decision',
    zValidator('json', z.object({ action: z.enum(['accept', 'decline', 'revoke']) }).strict()),
    async (c) =>
      c.json(
        await decideProjectInvitation(
          db,
          c.get('platformAccount')!,
          c.req.param('id'),
          c.req.valid('json').action,
        ),
      ),
  )
  return app
}
