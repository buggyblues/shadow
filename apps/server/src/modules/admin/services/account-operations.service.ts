import { setAccountAccess } from '../../identity/services/account-access'
import { randomUUID } from 'node:crypto'
import { and, desc, eq, or, sql } from 'drizzle-orm'
import type { Database, DatabaseTransaction } from '../../../db'
import { users, economyAuditEvents as events } from '../../../db/schema'
import { apiError } from '../../../lib/api-error'
import { sessionActor, type Actor } from '../../../security/actor'
import { lockEconomyAccount } from '../../../security/economy-account'
import type { EconomyAuditService } from '../../billing/services/economy-audit.service'
import type { EconomyIdempotencyService } from '../../billing/services/economy-idempotency.service'

type Status = typeof users.$inferSelect.economyStatus
type AllowedStatus = Exclude<Status, 'banned'>
type Page = { limit: number; offset: number }
const action = 'account.economy.change'
const accessAction = 'account.access.change'
type AccessState = 'active' | 'suspended'
type AccessCommand = {
  expectedVersion: string
  expectedStatus: AccessState
  status: AccessState
  reason: string
  idempotencyKey: string
}
const accountFields = {
  userId: users.id,
  username: users.username,
  displayName: users.displayName,
  isAdmin: users.isAdmin,
  isBot: users.isBot,
  economyStatus: users.economyStatus,
  suspendedAt: users.suspendedAt,
  createdAt: users.createdAt,
  updatedAt: users.updatedAt,
}

async function history(
  tx: DatabaseTransaction,
  userId: string,
  { limit, offset }: Page,
  kind = action,
) {
  return tx
    .select({
      id: events.id,
      // Historical audit rows can include a JWT identifier after the principal.
      operatorId: sql<string>`split_part(${events.actorId},':',1)`,
      createdAt: events.createdAt,
      previous: sql<string>`${events.metadata}->>'previous'`,
      status: sql<string>`${events.metadata}->>'status'`,
      reason: sql<string>`${events.metadata}->>'reason'`,
    })
    .from(events)
    .where(
      and(
        eq(events.resourceKind, 'account'),
        eq(events.resourceId, userId),
        eq(events.action, kind),
        eq(events.result, 'succeeded'),
      ),
    )
    .orderBy(desc(events.createdAt), desc(events.id))
    .limit(limit)
    .offset(offset)
}

export class AccountOperationsService {
  constructor(
    private deps: {
      db: Database
      economyAuditService: EconomyAuditService
      economyIdempotencyService: EconomyIdempotencyService
    },
  ) {}

  async list({
    limit,
    offset,
    q,
    economyStatus,
    accountType,
    accessStatus,
  }: Page & {
    q?: string
    economyStatus?: Status
    accountType?: 'user' | 'bot' | 'admin'
    accessStatus?: AccessState
  }) {
    const items = await this.deps.db
      .select(accountFields)
      .from(users)
      .where(
        and(
          economyStatus && eq(users.economyStatus, economyStatus),
          accessStatus === 'suspended'
            ? sql`${users.suspendedAt} IS NOT NULL`
            : accessStatus === 'active'
              ? sql`${users.suspendedAt} IS NULL`
              : undefined,
          accountType === 'admin'
            ? eq(users.isAdmin, true)
            : accountType
              ? eq(users.isBot, accountType === 'bot')
              : undefined,
          q
            ? or(
                sql`strpos(lower(${users.username}),lower(${q}))>0`,
                sql`strpos(lower(${users.displayName}),lower(${q}))>0`,
                sql`${users.id}::text = lower(${q})`,
              )
            : undefined,
        ),
      )
      .orderBy(desc(users.createdAt), desc(users.id))
      .limit(limit)
      .offset(offset)
    return { items }
  }

  async read(userId: string, page: Page) {
    return this.deps.db.transaction(async (tx) => {
      const [user] = await tx
        .select(accountFields)
        .from(users)
        .where(eq(users.id, userId))
        .for('share')
      if (!user) throw apiError('ACCOUNT_NOT_FOUND', 404)
      return this.snapshot(tx, userId, user.economyStatus, page)
    })
  }

  private async snapshot(
    tx: DatabaseTransaction,
    userId: string,
    economyStatus: Status,
    page: Page,
  ) {
    const entries = await history(tx, userId, page)
    const latest = page.offset ? await history(tx, userId, { limit: 1, offset: 0 }) : entries
    return { userId, economyStatus, version: latest[0]?.id ?? 'initial', entries }
  }

  private async accessSnapshot(tx: DatabaseTransaction, userId: string, page: Page) {
    const [user] = await tx
      .select({ at: users.suspendedAt })
      .from(users)
      .where(and(eq(users.id, userId), eq(users.isBot, false)))
      .for('share')
    if (!user) throw apiError('ACCOUNT_NOT_FOUND', 404)
    const entries = await history(tx, userId, page, accessAction)
    const latest = page.offset
      ? await history(tx, userId, { limit: 1, offset: 0 }, accessAction)
      : entries
    return {
      userId,
      status: user.at ? 'suspended' : 'active',
      suspendedAt: user.at,
      version: latest[0]?.id ?? 'initial',
      entries,
    }
  }

  access(userId: string, page: Page) {
    return this.deps.db.transaction((tx) => this.accessSnapshot(tx, userId, page))
  }

  async changeAccess(actor: Actor, userId: string, command: AccessCommand) {
    const { userId: actorUserId } = sessionActor(actor)
    if (actorUserId === userId) throw apiError('INDEPENDENT_REVIEW_REQUIRED', 403)
    return this.deps.db.transaction(async (tx) => {
      const target = await lockEconomyAccount(tx, userId, actor)
      if (target.admin) throw apiError('PROTECTED_ACCOUNT', 403)
      const current = target.suspendedAt ? 'suspended' : 'active'
      const [latest] = await history(tx, userId, { limit: 1, offset: 0 }, accessAction)
      const version = latest?.id ?? 'initial'
      const { idempotencyKey: key, ...fields } = command
      const request = { userId, ...fields }
      let revoked: Awaited<ReturnType<typeof setAccountAccess>> = { devices: [], bots: [] }
      await this.deps.economyIdempotencyService.once(
        tx,
        { actorUserId, action: accessAction, key, request },
        async () => {
          if (fields.expectedVersion !== version || fields.expectedStatus !== current)
            throw apiError('ACCOUNT_ACCESS_CHANGED', 409)
          if (fields.status === current) throw apiError('ACCOUNT_ACCESS_UNCHANGED', 409)
          revoked = await setAccountAccess(tx, userId, fields.status === 'suspended')
          const eventId = randomUUID()
          await this.deps.economyAuditService.record(
            {
              eventId,
              predecessor: latest?.id,
              actor,
              action: accessAction,
              resource: { kind: 'account', id: userId },
              request,
              idempotencyKey: key,
              result: 'succeeded',
              metadata: {
                previous: current,
                status: fields.status,
                reason: fields.reason,
                devices: revoked.devices.length,
                bots: revoked.bots.length,
              },
            },
            tx,
          )
          return eventId
        },
      )
      const state = await this.accessSnapshot(tx, userId, { limit: 30, offset: 0 })
      return { state, revoked }
    })
  }

  async change(
    actor: Actor,
    userId: string,
    input: {
      expectedStatus: AllowedStatus
      expectedVersion: string
      status: AllowedStatus
      reason: string
      idempotencyKey: string
    },
  ) {
    const { userId: actorUserId } = sessionActor(actor)
    if (actorUserId === userId) throw apiError('INDEPENDENT_REVIEW_REQUIRED', 403)
    const { idempotencyKey: key, ...fields } = input
    return this.deps.db.transaction(async (tx) => {
      const target = await lockEconomyAccount(tx, userId, actor)
      if (target.admin || target.economy === 'banned') throw apiError('PROTECTED_ACCOUNT', 403)
      let current = target.economy
      const request = { userId, ...fields }
      await this.deps.economyIdempotencyService.once(
        tx,
        { actorUserId, action, key, request },
        async () => {
          const [latest] = await history(tx, userId, { limit: 1, offset: 0 })
          if (
            fields.expectedStatus !== current ||
            fields.expectedVersion !== (latest?.id ?? 'initial')
          )
            throw apiError('ECONOMY_STATUS_CHANGED', 409)
          if (fields.status === current) throw apiError('ECONOMY_STATUS_UNCHANGED', 409)
          const eventId = randomUUID()
          await tx
            .update(users)
            .set({ economyStatus: fields.status, updatedAt: sql`clock_timestamp()` })
            .where(eq(users.id, userId))
          await this.deps.economyAuditService.record(
            {
              eventId,
              predecessor: latest?.id,
              actor,
              action,
              resource: { kind: 'account', id: userId },
              request,
              idempotencyKey: key,
              result: 'succeeded',
              metadata: { previous: current, status: fields.status, reason: fields.reason },
            },
            tx,
          )
          current = fields.status
          return eventId
        },
      )
      return this.snapshot(tx, userId, current, { limit: 30, offset: 0 })
    })
  }
}
