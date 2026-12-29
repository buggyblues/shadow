-- Preserve retired rates for audit. Signed contracts own their pricing and
-- snapshots. Nothing here reprices a lease or schedules a new payment.
CREATE TABLE agent_listing_retired_prices (
  listing_id uuid PRIMARY KEY, owner_id uuid NOT NULL,
  hourly_rate integer NOT NULL, daily_rate integer NOT NULL, monthly_rate integer NOT NULL,
  premium_markup integer NOT NULL, pricing_version integer NOT NULL,
  is_listed boolean NOT NULL, listing_status text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
INSERT INTO agent_listing_retired_prices(listing_id,owner_id,hourly_rate,daily_rate,monthly_rate,premium_markup,pricing_version,is_listed,listing_status)
 SELECT id,owner_id,hourly_rate,daily_rate,monthly_rate,premium_markup,pricing_version,is_listed,listing_status::text
 FROM agent_listings
 WHERE pricing_version<>2 OR hourly_rate<>0 OR daily_rate<>0 OR monthly_rate<>0 OR premium_markup<>0 OR NOT is_listed;
--> statement-breakpoint
UPDATE agent_listings SET listing_status='paused',updated_at=clock_timestamp()
 WHERE listing_status='active' AND (NOT is_listed OR pricing_version<>2 OR agent_id IS NULL);
--> statement-breakpoint
ALTER TABLE agent_listings
 DROP COLUMN hourly_rate, DROP COLUMN daily_rate, DROP COLUMN monthly_rate,
 DROP COLUMN premium_markup, DROP COLUMN is_listed,
 ALTER COLUMN pricing_version SET DEFAULT 2,
 ADD CONSTRAINT agent_listing_current_rate CHECK (listing_status <> 'active' OR pricing_version=2);
--> statement-breakpoint
ALTER TABLE rental_contracts ALTER COLUMN pricing_version SET DEFAULT 2;
