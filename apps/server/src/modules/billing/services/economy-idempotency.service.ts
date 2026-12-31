import { and, eq, sql } from 'drizzle-orm'
import { createHash, randomUUID } from 'node:crypto'
import type { Database, DatabaseTransaction } from '../../../db'
import { commerceIdempotencyKeys } from '../../../db/schema'
import { apiError } from '../../../lib/api-error'

type DbLike = Database | Parameters<Parameters<Database['transaction']>[0]>[0]

export class EconomyIdempotencyService {
  constructor(private deps: { db: Database }) {}

  /**
   * Commit a typed business mutation and its retry receipt together. Only a
   * request digest and the resulting resource ID are stored. Every retry must
   * re-read current resource state and pass authorization again.
   */
  async once(
    tx: DatabaseTransaction,
    input: { actorUserId: string; action: string; key: string; request: Record<string, unknown> },
    work: () => Promise<string>,
  ) {
    const { actorUserId, action, key, request } = input
    if (!key || key.length < 8 || key.length > 200) throw apiError('IDEMPOTENCY_KEY_REQUIRED', 400)
    const digest = createHash('sha256')
      .update(
        JSON.stringify(Object.entries(request).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
      )
      .digest('hex')
    const [created] = await tx
      .insert(commerceIdempotencyKeys)
      .values({ actorUserId, action, key })
      .onConflictDoNothing()
      .returning({ id: commerceIdempotencyKeys.id })
    if (!created) {
      const [saved] = await tx
        .select()
        .from(commerceIdempotencyKeys)
        .where(
          and(
            eq(commerceIdempotencyKeys.actorUserId, actorUserId),
            eq(commerceIdempotencyKeys.action, action),
            eq(commerceIdempotencyKeys.key, key),
          ),
        )
      if (saved?.status !== 'completed' || !saved.referenceId)
        throw apiError('ECONOMY_OPERATION_IN_PROGRESS', 409)
      if (saved.response?.digest !== digest) throw apiError('IDEMPOTENCY_KEY_CONFLICT', 409)
      return saved.referenceId
    }
    const id = await work()
    await this.complete({ actorUserId, action, key, referenceId: id, response: { digest } }, tx)
    return id
  }

  // A payment-provider call runs outside our transaction. Limit reclaim to
  // the provider's retry window and fence late completions with a fresh lease.
  async claimExternal<T extends Record<string, unknown>>(input: {
    actorUserId: string
    action: string
    key: string
    digest: string
  }): Promise<{ cached: T; lease: null } | { cached: null; lease: string }> {
    const { actorUserId, action, key, digest } = input
    if (!/^[!-~]{8,200}$/.test(key)) throw apiError('IDEMPOTENCY_KEY_REQUIRED', 400)
    return this.deps.db.transaction(async (tx) => {
      const lease = randomUUID()
      const now = Date.now()
      const response = { digest, lease }
      const [created] = await tx
        .insert(commerceIdempotencyKeys)
        .values({
          actorUserId,
          action,
          key,
          response,
          expiresAt: new Date(now + 23 * 60 * 60 * 1000),
        })
        .onConflictDoNothing()
        .returning({ id: commerceIdempotencyKeys.id })
      if (created) return { cached: null, lease }
      const [previous] = await tx
        .select()
        .from(commerceIdempotencyKeys)
        .where(
          and(
            eq(commerceIdempotencyKeys.actorUserId, actorUserId),
            eq(commerceIdempotencyKeys.action, action),
            eq(commerceIdempotencyKeys.key, key),
          ),
        )
        .for('update')
      if (previous?.status === 'completed' && previous.response)
        return { cached: previous.response as T, lease: null }
      if (
        !previous ||
        !previous.response?.digest ||
        now - previous.createdAt.getTime() >= 23 * 60 * 60 * 1000
      )
        throw apiError('PAYMENT_RECONCILIATION_REQUIRED', 409)
      if (previous.response.digest !== digest) throw apiError('IDEMPOTENCY_KEY_CONFLICT', 409)
      if (previous.status === 'started' && now - previous.updatedAt.getTime() < 5 * 60 * 1000)
        throw apiError('ECONOMY_OPERATION_IN_PROGRESS', 409)
      await tx
        .update(commerceIdempotencyKeys)
        .set({ status: 'started', error: null, response, updatedAt: new Date(now) })
        .where(eq(commerceIdempotencyKeys.id, previous.id))
      return { cached: null, lease }
    })
  }

  async getCompleted<T = Record<string, unknown>>(input: {
    actorUserId: string
    key: string
    action: string
  }) {
    const rows = await this.deps.db
      .select()
      .from(commerceIdempotencyKeys)
      .where(
        and(
          eq(commerceIdempotencyKeys.actorUserId, input.actorUserId),
          eq(commerceIdempotencyKeys.key, input.key),
          eq(commerceIdempotencyKeys.action, input.action),
        ),
      )
      .limit(1)

    const existing = rows[0]
    if (!existing) return null
    if (existing.status === 'completed') return existing.response as T
    if (existing.status === 'started') {
      throw apiError('ECONOMY_OPERATION_IN_PROGRESS', 409)
    }
    return null
  }

  async begin(
    input: {
      actorUserId: string
      key: string
      action: string
      ttlMs?: number
    },
    db: DbLike = this.deps.db,
  ) {
    if (!input.key || input.key.length < 8 || input.key.length > 200) {
      throw apiError('IDEMPOTENCY_KEY_REQUIRED', 400, { maxLength: 200 })
    }

    const inserted = await db
      .insert(commerceIdempotencyKeys)
      .values({
        actorUserId: input.actorUserId,
        key: input.key,
        action: input.action,
        status: 'started',
        expiresAt: new Date(Date.now() + (input.ttlMs ?? 24 * 60 * 60 * 1000)),
      })
      .onConflictDoNothing()
      .returning({ id: commerceIdempotencyKeys.id })
    if (inserted.length > 0) return inserted[0]!

    const [existing] = await db
      .select()
      .from(commerceIdempotencyKeys)
      .where(
        and(
          eq(commerceIdempotencyKeys.actorUserId, input.actorUserId),
          eq(commerceIdempotencyKeys.key, input.key),
          eq(commerceIdempotencyKeys.action, input.action),
        ),
      )
      .limit(1)

    if (existing?.status === 'failed') {
      const restarted = await db
        .update(commerceIdempotencyKeys)
        .set({
          status: 'started',
          error: null,
          response: null,
          referenceId: null,
          expiresAt: new Date(Date.now() + (input.ttlMs ?? 24 * 60 * 60 * 1000)),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(commerceIdempotencyKeys.actorUserId, input.actorUserId),
            eq(commerceIdempotencyKeys.key, input.key),
            eq(commerceIdempotencyKeys.action, input.action),
            eq(commerceIdempotencyKeys.status, 'failed'),
          ),
        )
        .returning({ id: commerceIdempotencyKeys.id })
      if (restarted.length > 0) return restarted[0]!
    }

    if (existing?.status === 'completed') {
      throw apiError('ECONOMY_OPERATION_COMPLETED', 409)
    }

    throw apiError('ECONOMY_OPERATION_IN_PROGRESS', 409)
  }

  async complete(
    input: {
      actorUserId: string
      key: string
      action: string
      lease?: string
      referenceId?: string | null
      response: Record<string, unknown>
    },
    db: DbLike = this.deps.db,
  ) {
    const rows = await db
      .update(commerceIdempotencyKeys)
      .set({
        status: 'completed',
        referenceId: input.referenceId ?? undefined,
        response: input.response,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(commerceIdempotencyKeys.actorUserId, input.actorUserId),
          eq(commerceIdempotencyKeys.key, input.key),
          eq(commerceIdempotencyKeys.action, input.action),
          input.lease
            ? and(
                eq(commerceIdempotencyKeys.status, 'started'),
                sql`${commerceIdempotencyKeys.response}->>'lease' = ${input.lease}`,
              )
            : undefined,
        ),
      )
      .returning({ id: commerceIdempotencyKeys.id })
    if (input.lease && !rows.length) throw apiError('PAYMENT_REQUEST_SUPERSEDED', 409)
  }

  async fail(
    input: {
      actorUserId: string
      key: string
      action: string
      lease?: string
      error: string
    },
    db: DbLike = this.deps.db,
  ) {
    await db
      .update(commerceIdempotencyKeys)
      .set({
        status: 'failed',
        error: input.error,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(commerceIdempotencyKeys.actorUserId, input.actorUserId),
          eq(commerceIdempotencyKeys.key, input.key),
          eq(commerceIdempotencyKeys.action, input.action),
          input.lease
            ? and(
                eq(commerceIdempotencyKeys.status, 'started'),
                sql`${commerceIdempotencyKeys.response}->>'lease' = ${input.lease}`,
              )
            : undefined,
        ),
      )
  }
}
