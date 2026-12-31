import { createHash } from 'node:crypto'
import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { cors } from 'hono/cors'
import { z } from 'zod'
import type { Database } from '../../../db'
import {
  cloudComputers as computers,
  applicationSessions as grants,
  agentTurns as turns,
} from '../../../db/schema'
import { turnInput } from '../../../lib/project-agent'
import { lockComputeOwner } from '../../../security/compute-account'
import { triggerPolicy } from '../../agents/services/agent-trigger.service'
import { studioComputerBusy } from '../../compute/services/computer-control.service'
import { cancelTurn, enqueueTurn, visibleTurn } from '../../projects/services/project-agent.service'
import { snapshotRow } from '../../storage/services/sandbox-workspace.service'

const uuid = z.string().uuid()
const approval = z.object({ challenge: z.string().regex(/^[a-f0-9]{64}$/) }).strict()
const invalid = { error: 'invalid_request' }
const denied = { error: 'session_unavailable' }
const now = sql`clock_timestamp()`
const live = and(isNull(grants.revokedAt), sql`${grants.expiresAt}>clock_timestamp()`)
function view(row: typeof grants.$inferSelect) {
  return {
    id: row.id,
    code: row.challenge.slice(0, 8).toUpperCase(),
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  }
}
export const applicationChallenge = (secret: string) =>
  createHash('sha256')
    .update('application-session-v1:' + secret)
    .digest('hex')

// Only the owner can approve an application challenge for this computer.
export function createApplicationApprovalHandler(db: Database, canAgent: (id: string) => boolean) {
  const h = new Hono()
  const paths = ['/:id/applications', '/:id/applications/:sessionId']
  h.on(['GET', 'POST', 'DELETE'], paths, async (c) => {
    const id = c.req.param('id') ?? '',
      sessionId = c.req.param('sessionId')
    const userId = c.get('user').userId
    const method = c.req.method
    if (
      !uuid.safeParse(id).success ||
      (method === 'DELETE' ? !uuid.safeParse(sessionId).success : !!sessionId)
    )
      return c.json(invalid, 400)
    const parsed =
      method === 'POST' ? approval.safeParse(await c.req.json().catch(() => null)) : undefined
    if (parsed && !parsed.success) return c.json(invalid, 400)
    if (parsed && !canAgent(userId)) return c.json({ error: 'agent_disabled' }, 403)
    return db.transaction(async (tx) => {
      if (!(await lockComputeOwner(tx, userId))) return c.json(denied, 403)
      const [project] = await tx
        .select()
        .from(computers)
        .where(
          and(eq(computers.id, id), eq(computers.userId, userId), isNull(computers.destroyedAt)),
        )
        .for('update')
      if (!project?.workspaceId) return c.json({ error: 'not_found' }, 404)
      const owned = and(eq(grants.userId, userId), eq(grants.computerId, id))
      if (method === 'DELETE' && sessionId) {
        const [removed] = await tx
          .update(grants)
          .set({ revokedAt: now })
          .where(and(owned, eq(grants.id, sessionId)))
          .returning({ id: grants.id })
        return removed ? c.json(removed) : c.json({ error: 'not_found' }, 404)
      }
      const sessions = await tx
        .select()
        .from(grants)
        .where(and(owned, live))
        .orderBy(desc(grants.createdAt))
      if (!parsed) return c.json({ sessions: sessions.map(view) })
      if (project.hostingId && !project.agentEnabled)
        return c.json({ error: 'hosting_in_use' }, 409)
      if (await studioComputerBusy(tx, id)) return c.json({ error: 'hosting_in_use' }, 409)
      const existing = sessions.find((v) => v.challenge === parsed.data.challenge)
      if (existing) return c.json(view(existing))
      if (sessions.length >= 5) return c.json({ error: 'session_limit' }, 429)
      const [grant] = await tx
        .insert(grants)
        .values({ computerId: id, userId, challenge: parsed.data.challenge })
        .onConflictDoNothing()
        .returning()
      return grant ? c.json(view(grant), 201) : c.json({ error: 'expired_challenge' }, 409)
    })
  })
  return h
}

// A sandboxed view has an opaque origin. This namespace accepts only
// short-lived proof-bearing sessions, never browser cookies or user API keys.
export function createApplicationSessionHandler(db: Database, policy = triggerPolicy()) {
  const h = new Hono()
  h.use(
    '*',
    cors({
      origin: '*',
      credentials: false,
      allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
      allowHeaders: ['Authorization', 'Content-Type'],
      maxAge: 600,
    }),
  )
  h.use('*', bodyLimit({ maxSize: 32768 }))
  h.on(['GET', 'POST', 'DELETE'], ['/session', '/turns', '/turns/:turnId/cancel'], async (c) => {
    c.header('Cache-Control', 'no-store')
    const auth = c.req.header('Authorization')
    const prefix = 'Bearer application_'
    if (!auth?.startsWith(prefix)) return c.json(denied, 401)
    const secret = auth.slice(prefix.length)
    if (!/^[0-9a-f]{64}$/.test(secret)) return c.json(denied, 401)
    const challenge = applicationChallenge(secret)
    const session = c.req.path.endsWith('/session'),
      turnId = c.req.param('turnId')
    if (session === (c.req.method === 'POST') || (turnId && !uuid.safeParse(turnId).success))
      return c.json(invalid, 400)
    const input =
      !session && !turnId ? turnInput.safeParse(await c.req.json().catch(() => null)) : undefined
    if (input && !input.success) return c.json(invalid, 400)
    return db.transaction(async (tx) => {
      const [link] = await tx.select().from(grants).where(eq(grants.challenge, challenge))
      if (!link)
        return session && c.req.method === 'GET'
          ? c.json({ pending: true }, 202)
          : c.json(denied, 401)
      const { computerId: id, userId } = link
      if (!(await lockComputeOwner(tx, userId))) return c.json(denied, 410)
      const lock = c.req.method === 'GET' ? 'share' : 'update'
      const [project] = await tx
        .select()
        .from(computers)
        .where(
          and(eq(computers.id, id), eq(computers.userId, userId), isNull(computers.destroyedAt)),
        )
        .for(lock)
      const [grant] = await tx
        .select()
        .from(grants)
        .where(and(eq(grants.id, link.id), live))
        .for(lock)
      if (!project?.workspaceId || !grant) return c.json(denied, 410)
      if (c.req.method === 'DELETE') {
        await tx.update(grants).set({ revokedAt: now }).where(eq(grants.id, grant.id))
        return c.json({ disconnected: true })
      }
      const release = policy(userId)
      if (!release) return c.json(denied, 403)
      const own = and(
        eq(turns.computerId, id),
        eq(turns.userId, userId),
        eq(turns.applicationSessionId, grant.id),
        eq(turns.origin, 'application'),
      )
      if (session) {
        const head = await snapshotRow(tx, userId, project.workspaceId)
        if (!head) return c.json(denied, 410)
        const recent = await tx
          .select()
          .from(turns)
          .where(own)
          .orderBy(desc(turns.createdAt), desc(turns.id))
          .limit(20)
        return c.json({
          pending: false,
          project: { name: head.name, revision: head.revision },
          expiresAt: grant.expiresAt,
          turns: recent.map(visibleTurn),
        })
      }
      if (turnId) {
        const [found] = await tx
          .select({ id: turns.id })
          .from(turns)
          .where(and(own, eq(turns.id, turnId)))
        if (!found) return c.json({ error: 'not_found' }, 404)
        const result = await cancelTurn(tx, userId, id, turnId)
        return result?.turn
          ? c.json({ turn: result.turn })
          : c.json({ error: 'already_finished' }, 409)
      }
      if (!input) return c.json(invalid, 400)
      const { revision, clientId, text } = input.data
      const result = await enqueueTurn(tx, userId, id, release, revision, {
        origin: 'application',
        clientId,
        text,
        applicationSessionId: grant.id,
      })
      if (result.error)
        return c.json({ error: result.error }, result.error === 'queue_full' ? 429 : 409)
      return c.json(result, result.replayed ? 200 : 202)
    })
  })
  return h
}
