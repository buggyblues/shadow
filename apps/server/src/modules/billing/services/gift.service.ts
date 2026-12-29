import { and, eq, gte, sql, desc, inArray } from 'drizzle-orm'
import type { Database, DatabaseTransaction } from '../../../db'
import { economyGiftItems, economyGifts } from '../../../db/schema'
import { apiError } from '../../../lib/api-error'
import { type Actor, actorFromUserId } from '../../../security/actor'
import type { CommunityAssetService } from '../../community/services/community-asset.service'
import type { EconomyAuditService } from './economy-audit.service'
import type { EconomyIdempotencyService } from './economy-idempotency.service'
import type { EconomyPolicyService } from './economy-policy.service'
import type { LedgerService } from './ledger.service'
import type { SettlementService } from './settlement.service'

function normalizeQuantity(value?: number) {
  return Math.max(Math.floor(value ?? 1), 1)
}

function positiveIntEnv(name: string, fallback: number) {
  const value = Number.parseInt(process.env[name] ?? '', 10)
  return Number.isFinite(value) && value > 0 ? value : fallback
}

function startOfUtcDay(date = new Date()) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
}

export class GiftService {
  constructor(
    private deps: {
      db: Database
      ledgerService: LedgerService
      communityAssetService: CommunityAssetService
      economyPolicyService: EconomyPolicyService
      economyAuditService: EconomyAuditService
      economyIdempotencyService: EconomyIdempotencyService
      settlementService: SettlementService
    },
  ) {}

  private async enforceGiftLimits(
    tx: DatabaseTransaction,
    input: { senderUserId: string; currencyAmount: number },
  ) {
    const maxCurrencyAmount = positiveIntEnv('SHADOWOB_GIFT_MAX_CURRENCY_AMOUNT', 1_000_000)
    if (input.currencyAmount > maxCurrencyAmount) {
      throw apiError('GIFT_CURRENCY_AMOUNT_LIMIT_EXCEEDED', 429, { maxCurrencyAmount })
    }

    const [daily] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(economyGifts)
      .where(
        and(
          eq(economyGifts.senderUserId, input.senderUserId),
          gte(economyGifts.createdAt, startOfUtcDay()),
        ),
      )
    const dailyCount = Number(daily?.count ?? 0)
    const dailyCountLimit = positiveIntEnv('SHADOWOB_GIFT_DAILY_COUNT_LIMIT', 100)
    if (dailyCount >= dailyCountLimit) {
      throw apiError('GIFT_DAILY_COUNT_LIMIT_EXCEEDED', 429, { dailyCountLimit })
    }
  }

  async sendGift(input: {
    senderUserId: string
    recipientUserId: string
    assets?: Array<{ assetGrantId: string; quantity?: number }>
    currencies?: Array<{ currencyCode: 'shrimp_coin'; amount: number }>
    message?: string
    idempotencyKey: string
    actor?: Actor
  }) {
    if (input.senderUserId === input.recipientUserId) {
      throw apiError('GIFT_SELF_NOT_ALLOWED', 400)
    }
    const assets = input.assets ?? []
    const currencies = input.currencies ?? []
    if (assets.length === 0 && currencies.length === 0) {
      throw apiError('GIFT_EMPTY', 400)
    }
    if (
      currencies.some(
        (item) =>
          item.currencyCode !== 'shrimp_coin' ||
          !Number.isSafeInteger(item.amount) ||
          item.amount <= 0,
      )
    ) {
      throw apiError('GIFT_CURRENCY_AMOUNT_INVALID', 400)
    }
    if (
      assets.some((item) => !Number.isSafeInteger(item.quantity ?? 1) || (item.quantity ?? 1) <= 0)
    ) {
      throw apiError('GIFT_ASSET_QUANTITY_INVALID', 400)
    }
    if (
      assets.length > 20 ||
      currencies.length > 5 ||
      new Set(assets.map((item) => item.assetGrantId)).size !== assets.length
    )
      throw apiError('GIFT_ITEMS_INVALID', 400)
    const currencyAmount = currencies.reduce((sum, item) => sum + item.amount, 0)
    if (!Number.isSafeInteger(currencyAmount) || currencyAmount > 2147483647)
      throw apiError('GIFT_CURRENCY_AMOUNT_INVALID', 400)
    const actor = input.actor ?? actorFromUserId(input.senderUserId)
    await this.deps.economyPolicyService.authorize({
      actor,
      action: 'gift.send',
      resource: { kind: 'user', id: input.recipientUserId },
      scope: { kind: 'gift', id: input.recipientUserId },
      dataClass: 'financial',
      targetUserId: input.senderUserId,
    })

    return this.deps.db.transaction(async (tx) => {
      await this.deps.economyPolicyService.lockTransfer(tx, actor, input, 'GIFT')
      const id = await this.deps.economyIdempotencyService.once(
        tx,
        {
          actorUserId: input.senderUserId,
          action: 'economy.gift.send',
          key: input.idempotencyKey,
          request: {
            recipientUserId: input.recipientUserId,
            message: input.message,
            assets: assets.map((item) => [item.assetGrantId, item.quantity ?? 1]),
            currencies: currencies.map((item) => [item.currencyCode, item.amount]),
          },
        },
        async () => {
          await this.enforceGiftLimits(tx, { senderUserId: input.senderUserId, currencyAmount })
          const [gift] = await tx
            .insert(economyGifts)
            .values({
              senderUserId: input.senderUserId,
              recipientUserId: input.recipientUserId,
              message: input.message,
              idempotencyKey: input.idempotencyKey,
              metadata: { assetCount: assets.length, currencyCount: currencies.length },
            })
            .returning()
          if (!gift) throw apiError('GIFT_CREATE_FAILED', 500)

          if (currencyAmount > 0) {
            await this.deps.ledgerService.debit(
              {
                userId: input.senderUserId,
                amount: currencyAmount,
                type: 'purchase',
                referenceId: gift.id,
                referenceType: 'gift',
                note: '社区赠送',
              },
              tx,
            )
            await this.deps.settlementService.createLine(
              {
                sellerUserId: input.recipientUserId,
                sourceType: 'gift',
                sourceId: gift.id,
                grossAmount: currencyAmount,
              },
              tx,
            )
            await tx.insert(economyGiftItems).values(
              currencies.map((item) => ({
                giftId: gift.id,
                itemKind: 'currency' as const,
                currencyCode: item.currencyCode,
                amount: item.amount,
              })),
            )
          }

          for (const [index, asset] of assets.entries()) {
            const quantity = normalizeQuantity(asset.quantity)
            const grant = await this.deps.communityAssetService.transferGrant(
              {
                actorUserId: input.senderUserId,
                recipientUserId: input.recipientUserId,
                grantId: asset.assetGrantId,
                quantity,
                referenceType: 'gift',
                referenceId: gift.id,
                idempotencyKey: 'gift:' + gift.id + ':asset:' + index,
                actor,
              },
              tx,
            )
            await tx.insert(economyGiftItems).values({
              giftId: gift.id,
              itemKind: 'asset',
              assetGrantId: grant.id,
              assetDefinitionId: grant.definitionId,
              quantity,
            })
          }

          await this.deps.economyAuditService.record(
            {
              actor,
              action: 'gift.send',
              resource: { kind: 'gift', id: gift.id },
              scope: { kind: 'user', id: input.recipientUserId },
              idempotencyKey: input.idempotencyKey,
              request: input,
              result: 'succeeded',
              metadata: { currencyAmount, assetCount: assets.length },
            },
            tx,
          )

          return gift.id
        },
      )
      const [row] = await tx
        .select()
        .from(economyGifts)
        .where(and(eq(economyGifts.id, id), eq(economyGifts.senderUserId, input.senderUserId)))
      if (!row) throw apiError('TRANSFER_NOT_FOUND', 404)
      return { gift: row }
    })
  }

  async listForUser(
    userId: string,
    page: { direction: 'received' | 'sent'; limit: number; offset: number },
  ) {
    const { direction, limit, offset } = page
    const rows = await this.deps.db
      .select()
      .from(economyGifts)
      .where(
        eq(direction === 'sent' ? economyGifts.senderUserId : economyGifts.recipientUserId, userId),
      )
      .orderBy(desc(economyGifts.createdAt), desc(economyGifts.id))
      .limit(limit + 1)
      .offset(offset)
    const items = rows.slice(0, limit).map(({ idempotencyKey: _key, ...item }) => item)
    const nextOffset = rows.length > limit ? offset + limit : null
    const lines = items.length
      ? await this.deps.db
          .select()
          .from(economyGiftItems)
          .where(
            inArray(
              economyGiftItems.giftId,
              items.map((row) => row.id),
            ),
          )
          .orderBy(economyGiftItems.id)
      : []
    return {
      gifts: items.map((row) => ({
        ...row,
        items: lines.filter((line) => line.giftId === row.id),
      })),
      nextOffset,
    }
  }
}
