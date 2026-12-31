import { createHash } from 'node:crypto'
import { apiError } from '../../../lib/api-error'
import type { AgentListingDao } from '../data/agent-listing.dao'
/* ──────────────── Pricing Constants ──────────────── */

/** Default platform fee rate in basis points (500 = 5%) */
export const DEFAULT_PLATFORM_FEE_BPS = 500
const TOKEN_UNIT_PRICE = 1

export function rentalFee(subtotal: number, bps = DEFAULT_PLATFORM_FEE_BPS) {
  return Math.ceil((subtotal * bps) / 10000)
}

export function tokenQuote(tokens: number, bps: number) {
  const tokenCost = Math.ceil((tokens * TOKEN_UNIT_PRICE) / 1000)
  const platformFee = rentalFee(tokenCost, bps)
  return { tokenCost, platformFee, totalCost: tokenCost + platformFee }
}

/** Platform terms template */
export const PLATFORM_TERMS = `虾豆平台 Bot 租赁服务条款

1. 平台收取 5% 的服务手续费。
2. 出租方在租赁期间不得自行使用已出租的 Bot，违者需支付合同约定的违约金。
3. 使用方应遵守出租方设定的使用准则，不得滥用或用于非法用途。
4. 仅在报价约定 Token 另计时，租客可逐笔确认用量及费用，未经确认不扣款。
5. 签约收取首日租金，此后按每日结算时的在线状态计费，租客在私信中发送消息另按条计费。平台手续费按结算批次向上取整。
6. 任一方可提前终止租约，已产生的费用不予退还。
7. 发生争议时，平台审核后才能认定违约。确认出租方自用时，赔付金额等于约定押金。
8. 平台保留对违规行为进行处罚的权利。`

type Listing = NonNullable<Awaited<ReturnType<AgentListingDao['findById']>>>

export function offerSummary(listing: Listing) {
  return {
    id: listing.id,
    ownerId: listing.ownerId,
    botId: listing.botId,
    title: listing.title,
    description: listing.description,
    skills: listing.skills ?? [],
    tags: listing.tags ?? [],
    deviceTier: listing.deviceTier,
    osType: listing.osType,
    softwareTools: listing.softwareTools ?? [],
    availableFrom: listing.availableFrom,
    availableUntil: listing.availableUntil,
    baseDailyRate: listing.baseDailyRate,
    messageFee: listing.messageFee,
    depositAmount: listing.depositAmount,
    tokenFeePassthrough: listing.tokenFeePassthrough,
  }
}

// Only consumer-visible service terms are quoted. Page views, rental
// counters and other volatile listing metadata cannot invalidate consent.
function rentalTerms(listing: Listing, durationHours: number) {
  if (!listing.botId) throw apiError('RENTAL_BOT_UNAVAILABLE', 409)
  if (!Number.isInteger(durationHours) || durationHours < 1 || durationHours > 8760)
    throw apiError('RENTAL_INVALID_DURATION', 400)
  const offer = offerSummary(listing)
  if (offer.availableUntil && Date.now() + durationHours * 3600000 > offer.availableUntil.getTime())
    throw apiError('RENTAL_DURATION_UNAVAILABLE', 409)
  for (const amount of [offer.baseDailyRate, offer.messageFee, offer.depositAmount]) {
    if (!Number.isSafeInteger(amount) || amount < 0) throw apiError('RENTAL_PRICE_INVALID', 409)
  }
  const firstDayFee = rentalFee(offer.baseDailyRate)
  const dueNow = offer.depositAmount + offer.baseDailyRate + firstDayFee
  if (dueNow > 2147483647 || offer.messageFee + rentalFee(offer.messageFee) > 2147483647)
    throw apiError('RENTAL_AMOUNT_LIMIT', 409)
  return {
    offer,
    durationHours,
    ownerTerms: listing.guidelines ?? '',
    platformTerms: PLATFORM_TERMS,
    platformFeeRate: DEFAULT_PLATFORM_FEE_BPS,
    tokenPricePerThousand: offer.tokenFeePassthrough ? TOKEN_UNIT_PRICE : 0,
    firstDayFee,
    dueNow,
  }
}

export function quoteRental(listing: Listing, tenantId: string, durationHours: number) {
  if (tenantId === listing.ownerId) throw apiError('RENTAL_OWN_LISTING', 400)
  const terms = rentalTerms(listing, durationHours)
  return {
    ...terms,
    quoteId: createHash('sha256')
      .update(JSON.stringify([tenantId, terms]))
      .digest('hex'),
  }
}
