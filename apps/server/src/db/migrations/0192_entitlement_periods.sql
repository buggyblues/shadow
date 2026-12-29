-- One checkout receipt per independently billed subscription period. Mixed
-- baskets are settled at the order level and are never auto-renewed.
CREATE TABLE entitlement_periods (
  order_id uuid PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  entitlement_id uuid NOT NULL REFERENCES entitlements(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK(kind IN ('purchase','renewal')),
  paid_at timestamptz NOT NULL,
  paid_amount integer NOT NULL CHECK(paid_amount>0),
  starts_at timestamptz,
  expires_at timestamptz,
  CHECK (expires_at IS NULL OR (starts_at IS NOT NULL AND expires_at>starts_at))
);
--> statement-breakpoint
CREATE INDEX entitlement_periods_history ON entitlement_periods(entitlement_id,paid_at DESC,order_id);
--> statement-breakpoint
-- The old latest-order pointer is overwritten on every renewal. Recover
-- earlier renewals from successful internal events only. Do not reconstruct
-- historic access windows from today's catalog or alter grants and balances.
WITH links AS (
  SELECT e.id AS entitlement_id,e.order_id FROM entitlements e
   WHERE e.metadata->>'billingMode'='subscription' OR e.renewal_order_id IS NOT NULL
  UNION
  SELECT e.id,e.renewal_order_id FROM entitlements e WHERE e.renewal_order_id IS NOT NULL
  UNION
  SELECT e.id,o.id FROM economy_audit_events a
    JOIN entitlements e ON e.id::text=a.scope_id
    JOIN orders o ON o.id::text=a.resource_id
   WHERE a.actor_kind='system' AND a.action='entitlement.renew' AND a.result='succeeded'
     AND a.scope_kind='entitlement' AND a.resource_kind='order'
), identified AS (
  SELECT *,count(*) OVER(PARTITION BY order_id) AS matches FROM links
)
INSERT INTO entitlement_periods(order_id,entitlement_id,kind,paid_at,paid_amount,starts_at,expires_at)
 SELECT o.id,e.id,CASE WHEN e.order_id=o.id THEN 'purchase' ELSE 'renewal' END,o.paid_at,o.total_amount,
   CASE WHEN o.id=coalesce(e.renewal_order_id,e.order_id) THEN e.starts_at END,
   CASE WHEN o.id=coalesce(e.renewal_order_id,e.order_id) AND e.expires_at>e.starts_at THEN e.expires_at END
 FROM identified l JOIN entitlements e ON e.id=l.entitlement_id
 JOIN orders o ON o.id=l.order_id AND o.shop_id=e.shop_id AND o.buyer_id=e.user_id
 WHERE l.matches=1 AND o.total_amount>0 AND o.paid_at IS NOT NULL
   AND (SELECT count(*) FROM order_items i WHERE i.order_id=o.id)=1
   AND EXISTS (SELECT 1 FROM order_items i WHERE i.order_id=o.id AND i.product_id=e.product_id)
   AND EXISTS (SELECT 1 FROM wallet_transactions t JOIN wallets w ON w.id=t.wallet_id
     WHERE t.reference_type='order' AND t.reference_id=o.id AND t.type='purchase'
       AND t.amount=-o.total_amount AND w.user_id=o.buyer_id);
