-- Keep signed prices and ledger entries immutable. Do not convert hourly
-- agreements or past payments into approved daily or token charges.
DO $$
BEGIN
 IF EXISTS (SELECT 1 FROM rental_contracts
              WHERE pricing_version<>2 OR hourly_rate<>0 OR daily_rate<>0 OR monthly_rate<>0)
    OR EXISTS (SELECT 1 FROM rental_usage_records
              WHERE billing_status='legacy' OR rental_cost<>0 OR electricity_cost<>0) THEN
    RAISE EXCEPTION 'Reconcile historical rental payments before retiring hourly billing';
 END IF;
END $$;
--> statement-breakpoint
-- An unsigned hourly offer cannot be transformed into a free daily offer.
UPDATE agent_listings SET listing_status='closed', updated_at=clock_timestamp()
 WHERE pricing_version<>2;
--> statement-breakpoint
ALTER TABLE agent_listings DROP CONSTRAINT agent_listing_current_rate,
 DROP COLUMN pricing_version,
 ADD CONSTRAINT agent_listing_prices CHECK (base_daily_rate>=0 AND message_fee>=0 AND deposit_amount>=0);
--> statement-breakpoint
DROP TABLE agent_listing_retired_prices;
--> statement-breakpoint
ALTER TABLE rental_contracts DROP COLUMN pricing_version, DROP COLUMN hourly_rate,
 DROP COLUMN daily_rate, DROP COLUMN monthly_rate, DROP COLUMN last_billed_online_seconds,
 ADD CONSTRAINT rental_contract_prices CHECK (base_daily_rate>=0 AND message_fee>=0 AND deposit_amount>=0);
--> statement-breakpoint
ALTER TABLE rental_usage_records DROP CONSTRAINT rental_usage_charge_status,
 ALTER COLUMN billing_status DROP DEFAULT,
 DROP COLUMN rental_cost, DROP COLUMN electricity_cost,
 ADD CONSTRAINT rental_usage_charge_status CHECK (
    token_cost>=0 AND base_rental_cost>=0 AND message_cost>=0 AND platform_fee>=0
    AND total_cost=token_cost::bigint+base_rental_cost+message_cost+platform_fee
    AND (
      (billing_status='platform' AND token_cost=0 AND base_rental_cost::bigint+message_cost>0)
      OR (billing_status IN ('included','pending','declined') AND total_cost=0)
      OR (billing_status='approved' AND token_cost>0 AND base_rental_cost=0 AND message_cost=0)
    )
 );
