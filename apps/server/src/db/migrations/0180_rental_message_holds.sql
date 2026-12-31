-- One live reservation per rental, released only in the billing transaction.
-- Do not silently drop a frozen amount when deleting an unsettled contract.
CREATE TABLE rental_message_holds (
  contract_id uuid PRIMARY KEY REFERENCES rental_contracts(id) ON DELETE RESTRICT,
  wallet_id uuid NOT NULL REFERENCES wallets(id) ON DELETE RESTRICT,
  amount integer NOT NULL CHECK (amount>0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX rental_message_holds_wallet ON rental_message_holds(wallet_id);
