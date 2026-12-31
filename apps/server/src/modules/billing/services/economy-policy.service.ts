import { apiError } from '../../../lib/api-error'
import type { FriendshipDao } from '../../social/data/friendship.dao'
import { asc, inArray, eq } from 'drizzle-orm'
import type { Database, DatabaseTransaction } from '../../../db'
import { users } from '../../../db/schema'
import { type Actor, actorHasScope, actorUserId } from '../../../security/actor'

export type EconomyAction =
  | 'wallet.read'
  | 'recharge.create'
  | 'recharge.webhook'
  | 'order.purchase'
  | 'offer.purchase'
  | 'wallet.refund'
  | 'wallet.adjust'
  | 'fulfillment.process'
  | 'settlement.process'
  | string

export type EconomyDataClass = 'public' | 'commercial' | 'financial' | 'restricted' | 'secret'

export type EconomyPolicyInput = {
  actor: Actor
  action: EconomyAction
  resource: { kind: string; id?: string | null }
  scope?: { kind: string; id?: string | null }
  dataClass: EconomyDataClass
  requiredScope?: string
  targetUserId?: string | null
}

function isWriteAction(action: string) {
  return !action.endsWith('.read') && action !== 'wallet.read'
}

function economyScopeForAction(action: string) {
  if (action === 'wallet.read') return 'economy:wallet:read'
  if (action === 'order.purchase' || action === 'offer.purchase') return 'economy:orders:write'
  if (action === 'recharge.create') return 'economy:recharge:write'
  if (action === 'wallet.refund') return 'economy:refunds:write'
  if (action === 'wallet.adjust') return 'economy:admin:adjust'
  if (action === 'fulfillment.process') return 'economy:fulfillment:write'
  if (action === 'settlement.process') return 'economy:settlements:write'
  if (
    action === 'asset.grant' ||
    action === 'asset.lock' ||
    action === 'asset.unlock' ||
    action === 'asset.transfer' ||
    action === 'asset.consume' ||
    action === 'asset.revoke' ||
    action === 'asset.expire' ||
    action === 'asset.definition.create' ||
    action === 'asset.definition.update'
  ) {
    return 'economy:assets:write'
  }
  if (action === 'tip.send') return 'economy:tips:write'
  if (action === 'gift.send') return 'economy:gifts:write'
  return `economy:${action.replaceAll('.', ':')}`
}

export class EconomyPolicyService {
  constructor(private deps: { db: Database; friendshipDao: Pick<FriendshipDao, 'isBlocked'> }) {}

  // Stable lock order covers opposite transfers. The daily totals are read only
  // after locking the sender, so concurrent keys cannot pass the same limit.
  async lockTransfer(
    tx: DatabaseTransaction,
    actor: Actor,
    input: { senderUserId: string; recipientUserId: string },
    kind: 'TIP' | 'GIFT',
  ) {
    const { senderUserId, recipientUserId } = input
    if (actor.kind === 'system' || actorUserId(actor) !== senderUserId)
      throw apiError('TRANSFER_ACTOR_MISMATCH', 403)
    if (senderUserId === recipientUserId) throw apiError(kind + '_SELF_NOT_ALLOWED', 400)
    const rows = await tx
      .select({
        id: users.id,
        bot: users.isBot,
        suspendedAt: users.suspendedAt,
        economy: users.economyStatus,
      })
      .from(users)
      .where(inArray(users.id, [senderUserId, recipientUserId]))
      .orderBy(asc(users.id))
      .for('no key update')
    if (
      rows.find((row) => row.id === senderUserId && !row.suspendedAt && !row.bot)?.economy !==
      'normal'
    )
      throw apiError('ECONOMY_USER_RESTRICTED', 403)
    const recipient = rows.find((row) => row.id === recipientUserId)
    if (!recipient) throw apiError(kind + '_RECIPIENT_NOT_FOUND', 404)
    // An Agent has a separate identity and cannot cash out its owner's wallet.
    // Never redirect a request to an account the payer did not select.
    if (recipient.bot) throw apiError('HUMAN_RECIPIENT_REQUIRED', 409)
    if (recipient.suspendedAt) throw apiError(kind + '_RECIPIENT_BLOCKED', 403)
    if (recipient.economy === 'economy_restricted')
      throw apiError(kind + '_RECIPIENT_ECONOMY_RESTRICTED', 403)
    if (
      recipient.economy !== 'normal' ||
      (await this.deps.friendshipDao.isBlocked(senderUserId, recipientUserId, tx))
    )
      throw apiError(kind + '_RECIPIENT_BLOCKED', 403)
  }

  private async getUserEconomyStatus(userId: string, db: Database | DatabaseTransaction) {
    const rows = await db
      .select({
        suspendedAt: users.suspendedAt,
        economyStatus: users.economyStatus,
        isAdmin: users.isAdmin,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)
    return rows[0] ?? null
  }

  async authorize(input: EconomyPolicyInput, db: Database | DatabaseTransaction = this.deps.db) {
    const requiredScope = input.requiredScope ?? economyScopeForAction(input.action)

    if (input.actor.kind === 'system') {
      if (!actorHasScope(input.actor, requiredScope)) {
        throw Object.assign(new Error(`Requires capability: ${requiredScope}`), {
          status: 403,
          code: 'ECONOMY_SCOPE_REQUIRED',
          scope: requiredScope,
        })
      }
      return { ok: true as const, requiredScope }
    }

    if (['bot', 'oauth', 'pat'].includes(input.actor.kind) && isWriteAction(input.action)) {
      if (!actorHasScope(input.actor, requiredScope)) {
        throw Object.assign(new Error(`Requires economy scope: ${requiredScope}`), {
          status: 403,
          code: 'ECONOMY_SCOPE_REQUIRED',
          scope: requiredScope,
        })
      }
    }

    const userId = actorUserId(input.actor)
    const user = await this.getUserEconomyStatus(userId, db)
    if (!user) {
      throw Object.assign(new Error('Economy actor not found'), {
        status: 403,
        code: 'ECONOMY_ACTOR_NOT_FOUND',
      })
    }

    if (isWriteAction(input.action) && (user.economyStatus !== 'normal' || user.suspendedAt)) {
      throw Object.assign(new Error('Economy actions are restricted for this user'), {
        status: 403,
        code: 'ECONOMY_USER_RESTRICTED',
        economyStatus: user.economyStatus,
      })
    }

    if (
      input.action === 'wallet.adjust' &&
      !user.isAdmin &&
      !actorHasScope(input.actor, requiredScope)
    ) {
      throw Object.assign(new Error('Platform admin capability is required'), {
        status: 403,
        code: 'ECONOMY_ADMIN_REQUIRED',
        scope: requiredScope,
      })
    }

    return { ok: true as const, requiredScope }
  }
}
