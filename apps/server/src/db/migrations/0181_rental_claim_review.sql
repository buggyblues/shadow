-- Older reports do not identify their author. They can be inspected,
-- but their parties and consent must not be inferred for a new payout.
ALTER TABLE rental_violations ADD COLUMN reporter_id uuid;
--> statement-breakpoint
CREATE TABLE rental_claim_reviews (
  claim_id uuid PRIMARY KEY REFERENCES rental_violations(id) ON DELETE RESTRICT,
  reviewer_id uuid NOT NULL,
  decision varchar(16) NOT NULL CHECK (decision IN ('confirmed','dismissed')),
  reason varchar(300) NOT NULL CHECK (length(btrim(reason))>=3),
  paid_amount integer NOT NULL CHECK (paid_amount>=0 AND (paid_amount=0 OR decision='confirmed')),
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX rental_claim_queue ON rental_violations(created_at,id) WHERE resolved_at IS NULL;
