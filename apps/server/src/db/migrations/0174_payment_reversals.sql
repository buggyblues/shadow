ALTER TABLE payment_orders
  ADD COLUMN refunded_amount integer NOT NULL DEFAULT 0 CHECK (refunded_amount >= 0),
  ADD COLUMN chargeback_amount integer NOT NULL DEFAULT 0 CHECK (chargeback_amount >= 0),
  ADD COLUMN reversed_coins integer NOT NULL DEFAULT 0 CHECK (reversed_coins >= 0),
  ADD COLUMN held_coins integer NOT NULL DEFAULT 0 CHECK (held_coins >= 0),
  ADD COLUMN unrecovered_coins integer NOT NULL DEFAULT 0 CHECK (unrecovered_coins BETWEEN 0 AND held_coins);
--> statement-breakpoint
CREATE INDEX payment_orders_history_idx ON payment_orders(user_id, created_at, id);
--> statement-breakpoint
CREATE INDEX payment_orders_attention_idx ON payment_orders(updated_at, id)
  WHERE held_coins > 0 OR status = 'disputed';
--> statement-breakpoint
CREATE TABLE payment_reversals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_order_id uuid NOT NULL REFERENCES payment_orders(id) ON DELETE CASCADE,
  provider_id varchar(255) NOT NULL UNIQUE,
  kind varchar(16) NOT NULL CHECK (kind IN ('refund', 'dispute')),
  state varchar(24) NOT NULL CHECK (state IN ('pending', 'succeeded', 'failed', 'canceled', 'open', 'won', 'lost')),
  estimated boolean NOT NULL DEFAULT false,
  amount integer NOT NULL CHECK (amount > 0),
  currency varchar(3) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX payment_reversals_order_idx ON payment_reversals(payment_order_id);
--> statement-breakpoint
CREATE TABLE payment_recovery_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_order_id uuid NOT NULL REFERENCES payment_orders(id) ON DELETE CASCADE,
  delta integer NOT NULL CHECK (delta <> 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX payment_recovery_entries_order_idx ON payment_recovery_entries(payment_order_id);
--> statement-breakpoint
-- Legacy disputes recorded no monetary amount. Keep them open until the first
-- authoritative snapshot, which supplies the actual amount and final state.
INSERT INTO payment_reversals(payment_order_id, provider_id, kind, state, estimated, amount, currency, created_at)
  SELECT o.id, r.metadata ->> 'disputeId', 'dispute', 'open', true,
         coalesce(o.local_currency_amount, o.usd_amount), lower(coalesce(o.local_currency, 'usd')), r.created_at
    FROM payment_orders o JOIN risk_cases r ON r.resource_type = 'payment_order' AND r.resource_id = o.id::text
   WHERE o.status = 'disputed' AND r.kind = 'payment_dispute' AND r.status IN ('open', 'reviewing')
     AND length(r.metadata ->> 'disputeId') BETWEEN 1 AND 255
  ON CONFLICT DO NOTHING;
