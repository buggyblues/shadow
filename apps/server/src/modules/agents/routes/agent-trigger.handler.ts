import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import type { Database } from '../../../db'
import { createTrigger, updateTrigger } from '../../../lib/agent-triggers'
import type { HarnessRelease } from '../../../lib/harness-contract'
import { turnInput } from '../../../lib/project-agent'
import {
  addTrigger,
  availableRooms,
  changeTrigger,
  delegateMessage,
  fireWebhook,
  projectTriggers,
  triggerPolicy,
} from '../services/agent-trigger.service'

const uuid = z.string().uuid()
const valid = (...keys: string[]) => keys.every((k) => uuid.safeParse(k).success)
const status = (error: string) =>
  error === 'not_found' ? 404 : error === 'queue_full' || error === 'rate_limited' ? 429 : 409
const invalid = { error: 'invalid_request' }
const disabled = { error: 'agent_disabled' }
const delegate = z.object({ messageId: uuid, text: turnInput.shape.text }).strict()
// Mounted under the authenticated owner routes of computer-control.
export function createTriggerHandler(
  db: Database,
  releaseFor: (user: string) => HarnessRelease | undefined,
) {
  const h = new Hono()
  h.get('/rooms', async (c) => {
    const user = c.get('user').userId
    if (!releaseFor(user)) return c.json({ rooms: [] })
    return c.json(await availableRooms(db, user))
  })
  h.get('/:id/triggers', async (c) => {
    const id = c.req.param('id')
    if (!valid(id)) return c.json(invalid, 400)
    const result = await projectTriggers(db, id, c.get('user').userId)
    return 'error' in result ? c.json(result, 404) : c.json(result)
  })
  h.post('/:id/triggers', async (c) => {
    const id = c.req.param('id'),
      user = c.get('user').userId
    if (!releaseFor(user)) return c.json(disabled, 403)
    const parsed = createTrigger.safeParse(await c.req.json().catch(() => null))
    if (!valid(id) || !parsed.success) return c.json(invalid, 400)
    const result = await db.transaction((tx) => addTrigger(tx, id, user, parsed.data))
    return 'error' in result && result.error
      ? c.json(result, status(result.error))
      : c.json(result, 201)
  })
  h.post('/:id/triggers/:triggerId', async (c) => {
    const { id, triggerId } = c.req.param(),
      user = c.get('user').userId
    const parsed = updateTrigger.safeParse(await c.req.json().catch(() => null))
    if (!valid(id, triggerId) || !parsed.success) return c.json(invalid, 400)
    if (['resume', 'rotate'].includes(parsed.data.action) && !releaseFor(user))
      return c.json(disabled, 403)
    const result = await db.transaction((tx) => changeTrigger(tx, id, user, triggerId, parsed.data))
    return 'error' in result && result.error ? c.json(result, status(result.error)) : c.json(result)
  })
  h.post('/:id/triggers/:triggerId/messages', async (c) => {
    const { id, triggerId } = c.req.param(),
      user = c.get('user').userId
    const release = releaseFor(user)
    if (!release) return c.json(disabled, 403)
    const parsed = delegate.safeParse(await c.req.json().catch(() => null))
    if (!valid(id, triggerId) || !parsed.success) return c.json(invalid, 400)
    const result = await db.transaction((tx) =>
      delegateMessage(tx, user, id, triggerId, release, parsed.data.messageId, parsed.data.text),
    )
    if ('error' in result && result.error) return c.json(result, status(result.error))
    return c.json(result, 'replayed' in result && result.replayed ? 200 : 202)
  })
  return h
}
export function createAgentEventHandler(db: Database, policy = triggerPolicy()) {
  const h = new Hono()
  h.use('*', bodyLimit({ maxSize: 1024 }))
  h.post('/:id', async (c) => {
    c.header('Cache-Control', 'no-store')
    const id = c.req.param('id'),
      event = c.req.header('Idempotency-Key')
    const auth = c.req.header('Authorization')
    if (!auth || !/^Bearer [a-f0-9]{64}$/.test(auth)) return c.json({ error: 'not_found' }, 404)
    if (!event || !valid(id, event) || !['', '{}'].includes((await c.req.text()).trim()))
      return c.json(invalid, 400)
    const result = await db.transaction((tx) =>
      fireWebhook(tx, id, auth.slice(7), event.toLowerCase(), policy),
    )
    if ('error' in result && result.error) return c.json(result, status(result.error))
    return c.json(result, 'replayed' in result && result.replayed ? 200 : 202)
  })
  return h
}
