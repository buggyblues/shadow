import { and, eq, gte, sql, desc } from 'drizzle-orm'
import type { Database, DatabaseTransaction } from '../../../db'
import { z } from 'zod'
import { economyTips } from '../../../db/schema'
import { apiError } from '../../../lib/api-error'
import { type Actor, actorFromUserId } from '../../../security/actor'
import type { EconomyAuditService } from './economy-audit.service'
import type { EconomyIdempotencyService } from './economy-idempotency.service'
import type { EconomyPolicyService } from './economy-policy.service'
import type { LedgerService } from './ledger.service'
import { settlementFee, type SettlementService } from './settlement.service'

function maxTipAmount() {
  const value = Number.parseInt(process.env.SHADOWOB_MAX_TIP_AMOUNT ?? '', 10)
  return Number.isFinite(value) && value > 0 ? value : 100_000
}

function positiveIntEnv(name: string, fallback: number) {
  const value = Number.parseInt(process.env[name] ?? '', 10)
  return Number.isFinite(value) && value > 0 ? value : fallback
}

function startOfUtcDay(date = new Date()) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
}

export class TipService {
  constructor(
    private deps: {
      db: Database
      ledgerService: LedgerService
      settlementService: SettlementService
      economyPolicyService: EconomyPolicyService
      economyAuditService: EconomyAuditService
      economyIdempotencyService: EconomyIdempotencyService
    },
  ) {}

  private async enforceTipLimits(
    tx: DatabaseTransaction,
    input: {
      senderUserId: string
      amount: number
      context?: { kind: string; id: string }
    },
  ) {
    const since = startOfUtcDay()
    const [daily] = await tx
      .select({
        count: sql<number>`count(*)::int`,
        amount: sql<number>`coalesce(sum(${economyTips.amount}), 0)`,
      })
      .from(economyTips)
      .where(
        and(eq(economyTips.senderUserId, input.senderUserId), gte(economyTips.createdAt, since)),
      )
    const dailyCount = Number(daily?.count ?? 0)
    const dailyAmount = Number(daily?.amount ?? 0)
    const dailyCountLimit = positiveIntEnv('SHADOWOB_TIP_DAILY_COUNT_LIMIT', 100)
    const dailyAmountLimit = positiveIntEnv('SHADOWOB_TIP_DAILY_AMOUNT_LIMIT', 1_000_000)
    if (dailyCount >= dailyCountLimit) {
      throw apiError('TIP_DAILY_COUNT_LIMIT_EXCEEDED', 429, { dailyCountLimit })
    }
    if (dailyAmount + input.amount > dailyAmountLimit) {
      throw apiError('TIP_DAILY_AMOUNT_LIMIT_EXCEEDED', 429, { dailyAmountLimit })
    }

    if (!input.context) return
    const [contextDaily] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(economyTips)
      .where(
        and(
          eq(economyTips.senderUserId, input.senderUserId),
          eq(economyTips.contextKind, input.context.kind),
          eq(economyTips.contextId, input.context.id),
          gte(economyTips.createdAt, since),
        ),
      )
    const contextCount = Number(contextDaily?.count ?? 0)
    const contextLimit = positiveIntEnv('SHADOWOB_TIP_CONTEXT_DAILY_COUNT_LIMIT', 20)
    if (contextCount >= contextLimit) {
      throw apiError('TIP_CONTEXT_DAILY_LIMIT_EXCEEDED', 429, { contextLimit })
    }
  }

  async sendTip(input: {
    senderUserId: string
    recipientUserId: string
    amount: number
    message?: string
    context?: { kind: string; id: string }
    idempotencyKey: string
    actor?: Actor
  }) {
    if (input.senderUserId === input.recipientUserId) {
      throw apiError('TIP_SELF_NOT_ALLOWED', 400)
    }
    if (!Number.isSafeInteger(input.amount) || input.amount <= 0 || input.amount > maxTipAmount()) {
      throw apiError('TIP_AMOUNT_INVALID', 400, { maxAmount: maxTipAmount() })
    }
    const actor = input.actor ?? actorFromUserId(input.senderUserId)
    await this.deps.economyPolicyService.authorize({
      actor,
      action: 'tip.send',
      resource: { kind: 'user', id: input.recipientUserId },
      scope: input.context
        ? { kind: input.context.kind, id: input.context.id }
        : { kind: 'user', id: input.recipientUserId },
      dataClass: 'financial',
      targetUserId: input.senderUserId,
    })

    return this.deps.db.transaction(async (tx) => {
      await this.deps.economyPolicyService.lockTransfer(tx, actor, input, 'TIP')
      const id = await this.deps.economyIdempotencyService.once(
        tx,
        {
          actorUserId: input.senderUserId,
          action: 'economy.tip.send',
          key: input.idempotencyKey,
          request: {
            recipientUserId: input.recipientUserId,
            message: input.message,
            amount: input.amount,
            contextKind: input.context?.kind,
            contextId: input.context?.id,
          },
        },
        async () => {
          if (input.context?.kind === 'bot') {
            // Match the same Agent + creator the payer could see in a current
            // Space directory. The context alone never selects the payee.
            const id = z.string().uuid().safeParse(input.context.id)
            if (!id.success) throw apiError('TIP_BOT_INVALID', 400)
            const [match] = await tx.execute(sql`select a.id from agents a
               join users bot on bot.id=a.user_id and bot.is_bot and bot.suspended_at is null
               join members m on m.user_id=a.user_id
               join members viewer on viewer.server_id=m.server_id and viewer.user_id=${input.senderUserId}
               where a.id=${id.data} and a.owner_id=${input.recipientUserId}
               order by m.server_id limit 1 for share of a,m,viewer,bot`)
            if (!match) throw apiError('TIP_BOT_UNAVAILABLE', 409)
          }
          await this.enforceTipLimits(tx, input)
          const fee = settlementFee(input.amount)
          const [tip] = await tx
            .insert(economyTips)
            .values({
              senderUserId: input.senderUserId,
              recipientUserId: input.recipientUserId,
              amount: input.amount,
              contextKind: input.context?.kind,
              contextId: input.context?.id,
              message: input.message,
              platformFee: fee,
              sellerNet: input.amount - fee,
              idempotencyKey: input.idempotencyKey,
            })
            .returning()
          if (!tip) throw apiError('TIP_CREATE_FAILED', 500)

          await this.deps.ledgerService.debit(
            {
              userId: input.senderUserId,
              amount: input.amount,
              type: 'purchase',
              referenceId: tip.id,
              referenceType: 'tip',
              note: '社区打赏',
            },
            tx,
          )

          await this.deps.settlementService.createLine(
            {
              sellerUserId: input.recipientUserId,
              sourceType: 'tip',
              sourceId: tip.id,
              grossAmount: input.amount,
              platformFee: fee,
            },
            tx,
          )

          await this.deps.economyAuditService.record(
            {
              actor,
              action: 'tip.send',
              resource: { kind: 'tip', id: tip.id },
              scope: input.context
                ? { kind: input.context.kind, id: input.context.id }
                : { kind: 'user', id: input.recipientUserId },
              idempotencyKey: input.idempotencyKey,
              request: input,
              result: 'succeeded',
              metadata: { amount: input.amount, recipientUserId: input.recipientUserId },
            },
            tx,
          )

          return tip.id
        },
      )
      const [row] = await tx
        .select()
        .from(economyTips)
        .where(and(eq(economyTips.id, id), eq(economyTips.senderUserId, input.senderUserId)))
      if (!row) throw apiError('TRANSFER_NOT_FOUND', 404)
      return { tip: row }
    })
  }

  async listForUser(
    userId: string,
    page: { direction: 'received' | 'sent'; limit: number; offset: number },
  ) {
    const { direction, limit, offset } = page
    const rows = await this.deps.db
      .select()
      .from(economyTips)
      .where(
        eq(direction === 'sent' ? economyTips.senderUserId : economyTips.recipientUserId, userId),
      )
      .orderBy(desc(economyTips.createdAt), desc(economyTips.id))
      .limit(limit + 1)
      .offset(offset)
    const items = rows.slice(0, limit).map(({ idempotencyKey: _key, ...item }) => item)
    const nextOffset = rows.length > limit ? offset + limit : null
    return { tips: items, nextOffset }
  }
}
