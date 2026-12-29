-- A one-time proof never authorizes receipt email by itself.
CREATE TABLE account_email_challenges (
  subject_hash varchar(64) PRIMARY KEY,
  challenge_id uuid NOT NULL DEFAULT gen_random_uuid(),
  digest varchar(64) NOT NULL,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  issued_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz
);
--> statement-breakpoint
CREATE INDEX account_email_challenges_expiry ON account_email_challenges(expires_at);
--> statement-breakpoint
CREATE TABLE account_mailboxes (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  address varchar(255) NOT NULL,
  verified_at timestamptz NOT NULL,
  receipt_email boolean NOT NULL DEFAULT false,
  consent_id uuid NOT NULL DEFAULT gen_random_uuid(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE FUNCTION invalidate_account_mailbox() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM account_mailboxes WHERE user_id=NEW.id;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER account_mailbox_changed AFTER UPDATE OF email ON users
FOR EACH ROW WHEN (OLD.email IS DISTINCT FROM NEW.email)
EXECUTE FUNCTION invalidate_account_mailbox();
--> statement-breakpoint
CREATE TABLE wallet_receipt_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  transaction_id uuid NOT NULL UNIQUE REFERENCES wallet_transactions(id) ON DELETE CASCADE,
  consent_id uuid NOT NULL,
  state varchar(12) NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','sending','sent','skipped','failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  failure_code varchar(48)
);
--> statement-breakpoint
CREATE INDEX wallet_receipt_due ON wallet_receipt_outbox(state,next_attempt_at);
--> statement-breakpoint
CREATE INDEX wallet_receipt_user ON wallet_receipt_outbox(user_id,created_at);
--> statement-breakpoint
-- Queue the receipt in the same transaction as the journal posting.
-- Only the wallet service writes money. No recipient, credential or message body is copied.
CREATE FUNCTION queue_wallet_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO wallet_receipt_outbox(user_id,transaction_id,consent_id)
  SELECT w.user_id,NEW.id,m.consent_id FROM wallets w
    JOIN account_mailboxes m ON m.user_id=w.user_id AND m.receipt_email
    JOIN users u ON u.id=m.user_id AND u.email=m.address
    WHERE w.id=NEW.wallet_id;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER queue_wallet_receipt_on_post AFTER INSERT ON wallet_transactions
FOR EACH ROW WHEN (NEW.reference_id IS NOT NULL AND NEW.reference_type IN
 ('order','payment_order','membership_period','settlement_line','settlement_reversal','payment_refund'))
EXECUTE FUNCTION queue_wallet_receipt();
