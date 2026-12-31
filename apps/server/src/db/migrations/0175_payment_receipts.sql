CREATE OR REPLACE TRIGGER queue_wallet_receipt_on_post AFTER INSERT ON wallet_transactions
FOR EACH ROW WHEN (NEW.reference_id IS NOT NULL AND NEW.reference_type IN
 ('order','payment_order','membership_period','settlement_line','settlement_reversal',
  'payment_refund','payment_recovery','wallet_adjustment'))
EXECUTE FUNCTION queue_wallet_receipt();
