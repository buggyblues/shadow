-- An owner-issued agent credential can attest usage but cannot debit a tenant.
-- Only fresh pending token reports are reviewable. Old charges are final here.
ALTER TABLE rental_usage_records
  ADD COLUMN billing_status text NOT NULL DEFAULT 'legacy',
  ADD COLUMN reviewed_at timestamptz,
  ADD CONSTRAINT rental_usage_charge_status CHECK (
    billing_status IN ('legacy','platform')
    OR (billing_status IN ('included','pending','declined') AND total_cost=0 AND token_cost=0 AND platform_fee=0)
    OR (billing_status='approved' AND token_cost>0 AND platform_fee>=0 AND total_cost=token_cost+platform_fee)
  ),
  ADD CONSTRAINT rental_usage_review_time CHECK (
    (billing_status IN ('declined','approved'))=(reviewed_at IS NOT NULL)
  );
