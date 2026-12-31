import { requireDevice } from '../identity/authorization'
import { disconnectDevice } from '../identity/sessions'
import type { Actor } from '../../security/actor'
import type { AccountOperationsService } from './services/account-operations.service'
import { zValidator } from '@hono/zod-validator'
import type { Hono, MiddlewareHandler } from 'hono'
import { sessionActor } from '../../security/actor'
import { z } from 'zod'
import type { AppContainer } from '../../bootstrap/services'
import { commandKey, economicReason, pageQuery } from '../../lib/economy-input'

const requireOperatorSession: MiddlewareHandler = async (c, next) => {
  sessionActor(c.get('actor'))
  await next()
}
const status = z.enum(['normal', 'economy_restricted', 'frozen'])
const target = z.object({ userId: z.string().uuid() })

const accessState = z.enum(['active', 'suspended'])
async function changeAccountAccess(
  container: AppContainer,
  actor: Actor,
  userId: string,
  command: Parameters<AccountOperationsService['changeAccess']>[2],
) {
  const { state, revoked } = await container
    .resolve('accountOperationsService')
    .changeAccess(actor, userId, command)
  const io = container.resolve('io', { allowUnregistered: true })
  if (io) {
    for (const device of revoked.devices) disconnectDevice(io, device.id)
    for (const bot of revoked.bots) io.to('user:' + bot.id).disconnectSockets?.(true)
  }
  return state
}

export function registerAdminAccounts(h: Hono, container: AppContainer) {
  h.get(
    '/accounts',
    requireOperatorSession,
    zValidator(
      'query',
      pageQuery.extend({
        q: z.string().trim().min(1).max(64).optional(),
        economyStatus: z.union([status, z.literal('banned')]).optional(),
        accessStatus: accessState.optional(),
        accountType: z.enum(['user', 'bot', 'admin']).optional(),
      }),
    ),
    async (c) =>
      c.json(await container.resolve('accountOperationsService').list(c.req.valid('query'))),
  )

  h.get(
    '/accounts/:userId/access',
    requireDevice,
    zValidator('param', target),
    zValidator('query', pageQuery),
    async (c) =>
      c.json(
        await container
          .resolve('accountOperationsService')
          .access(c.req.valid('param').userId, c.req.valid('query')),
      ),
  )
  h.post(
    '/accounts/:userId/access',
    requireDevice,
    zValidator('param', target),
    zValidator(
      'json',
      z
        .object({
          expectedStatus: accessState,
          expectedVersion: z.union([z.literal('initial'), z.string().uuid()]),
          status: accessState,
          reason: economicReason,
          idempotencyKey: commandKey,
        })
        .strict(),
    ),
    async (c) =>
      c.json(
        await changeAccountAccess(
          container,
          c.get('actor'),
          c.req.valid('param').userId,
          c.req.valid('json'),
        ),
      ),
  )

  h.get(
    '/accounts/:userId/economy',
    requireOperatorSession,
    zValidator('param', target),
    zValidator('query', pageQuery),
    async (c) =>
      c.json(
        await container
          .resolve('accountOperationsService')
          .read(c.req.valid('param').userId, c.req.valid('query')),
      ),
  )
  h.post(
    '/accounts/:userId/economy',
    requireOperatorSession,
    zValidator('param', target),
    zValidator(
      'json',
      z
        .object({
          expectedStatus: status,
          expectedVersion: z.union([z.literal('initial'), z.string().uuid()]),
          status,
          reason: economicReason,
          idempotencyKey: commandKey,
        })
        .strict(),
    ),
    async (c) =>
      c.json(
        await container
          .resolve('accountOperationsService')
          .change(c.get('actor'), c.req.valid('param').userId, c.req.valid('json')),
      ),
  )

  h.get(
    '/commerce/reviews',
    requireOperatorSession,
    zValidator(
      'query',
      pageQuery.extend({
        status: z.enum(['pending', 'closed']).default('pending'),
        shopId: z.string().uuid().optional(),
        userId: z.string().uuid().optional(),
      }),
    ),
    async (c) => c.json(await container.resolve('refundQueueService').list(c.req.valid('query'))),
  )
  h.get(
    '/commerce/reviews/:requestId',
    requireOperatorSession,
    zValidator('param', z.object({ requestId: z.string().uuid() })),
    async (c) =>
      c.json(await container.resolve('refundQueueService').read(c.req.valid('param').requestId)),
  )
}
