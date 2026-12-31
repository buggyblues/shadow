-- Do not choose a payee, price or permissions on behalf of a merchant.
-- Preserve every historical reference. Retire all conflicting defaults
-- together and require explicit publication to accept new orders.
WITH ambiguous AS (
 SELECT product_id FROM commerce_offers
 WHERE metadata->'defaultOffer'='true'::jsonb
 GROUP BY product_id HAVING count(*)>1
)
UPDATE commerce_offers AS o
 SET status=CASE WHEN o.status='archived' THEN o.status ELSE 'paused' END,
     metadata=o.metadata || jsonb_build_object(
        'defaultOffer',false,
        'retiredDefaultOffer',jsonb_build_object('reason','multiple_defaults','previousStatus',o.status)),
     updated_at=now()
 FROM ambiguous a WHERE o.product_id=a.product_id AND o.metadata->'defaultOffer'='true'::jsonb;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS commerce_offers_one_default
 ON commerce_offers (product_id) WHERE metadata->'defaultOffer'='true'::jsonb;
