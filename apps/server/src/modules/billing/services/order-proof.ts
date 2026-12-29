import { sql } from 'drizzle-orm'
import type { Database, DatabaseTransaction } from '../../../db'
import { apiError } from '../../../lib/api-error'

export const awaitingCompletion = 'order_awaiting_completion'

// One original buyer charge, in the right amount and currency. A direct
// payout cannot be combined with a new settlement. Match the net refund
// against the same buyer wallet before releasing a partial cancellation.
function proof(refund: number) {
  return sql`
 select o.id,o.shop_id,o.buyer_id,o.status,o.total_amount,o.paid_at,
   case
    when o.paid_at is null or o.currency<>'shrimp_coin' or c.charges<>1 or c.matched<>1 then 'charge_mismatch'
    when c.payouts<>0 then 'unmatched_payout'
    when c.refunds<>${refund > 0 ? 1 : 0} or c.refund_amount<>${refund} then 'refund_mismatch'
    when l.rows=0 then 'missing_reservation'
    when l.rows>1 then 'multiple_settlements'
    when l.valid<>1 then 'invalid_reservation'
   end as issue
 from orders o
 cross join lateral (
    select count(*) filter(where t.type='purchase') charges,
      count(*) filter(where t.type='purchase' and w.user_id=o.buyer_id and t.amount=-o.total_amount and t.currency=o.currency) matched,
      count(*) filter(where t.type='settlement') payouts,
      count(*) filter(where t.type='refund') refunds,
      coalesce(sum(t.amount) filter(where t.type='refund' and w.user_id=o.buyer_id and t.currency=o.currency),0) refund_amount
    from wallet_transactions t join wallets w on w.id=t.wallet_id
    where t.reference_type='order' and t.reference_id=o.id
 ) c
 cross join lateral (
    select count(*) as rows, count(*) filter(where s.status='held' and s.error_code=${awaitingCompletion}
      and s.seller_user_id is not null and s.shop_id=o.shop_id and s.gross_amount=o.total_amount
      and s.net_amount=s.held_amount and s.net_amount>=0 and s.platform_fee>=0
      and s.refund_amount=(s.gross_amount::bigint-s.platform_fee)*${refund}/nullif(s.gross_amount,0)
      and s.net_amount::bigint+s.platform_fee+s.refund_amount=s.gross_amount) valid
    from settlement_lines s where s.source_type='order' and s.source_id=o.id::text
 ) l`
}

export async function requireOrderProof(tx: DatabaseTransaction, orderId: string, refund = 0) {
  const [row] = await tx.execute<{ issue: string | null }>(
    sql`${proof(refund)} where o.id=${orderId} and o.total_amount>0`,
  )
  if (!row || row.issue) throw apiError('ORDER_PAYMENT_REVIEW_REQUIRED', 409)
}

export async function reviewUnsettledOrders(
  db: Database,
  input: { limit: number; offset: number; orderId?: string },
) {
  const rows = await db.execute(sql`
  with review as (
    ${proof(0)} where o.status in ('paid','processing','shipped','delivered') and o.total_amount>0
     ${input.orderId ? sql`and o.id=${input.orderId}` : sql``}
  )
  select id as "orderId",buyer_id as "buyerId",shop_id as "shopId",total_amount as "totalAmount",
     paid_at as "paidAt",status,issue from review where issue is not null
  order by paid_at nulls first,id limit ${input.limit + 1} offset ${input.offset}`)
  return {
    items: rows.slice(0, input.limit),
    nextOffset: rows.length > input.limit ? input.limit + input.offset : null,
  }
}
