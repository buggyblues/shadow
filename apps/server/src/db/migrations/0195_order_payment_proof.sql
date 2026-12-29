-- A charge can be looked up without first trusting the caller's wallet.
-- Unmatched historic rows remain unchanged and visible to operators.
CREATE INDEX wallet_transactions_order_proof ON wallet_transactions (reference_id, type, wallet_id)
 WHERE reference_type = 'order';
