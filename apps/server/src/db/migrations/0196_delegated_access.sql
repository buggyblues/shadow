-- Preserve every workspace, runtime lease and turn. Retire delegated access
-- independently so restoring an account never revives pre-suspension proofs.
ALTER TABLE users ADD COLUMN delegations_revoked_at timestamptz;
--> statement-breakpoint
UPDATE users SET delegations_revoked_at=clock_timestamp() WHERE suspended_at IS NOT NULL;
--> statement-breakpoint
DELETE FROM cloud_access_tickets t USING users u WHERE t.user_id=u.id AND u.suspended_at IS NOT NULL;
--> statement-breakpoint
UPDATE cloud_studio_sessions s SET revoked_at=clock_timestamp()
FROM users u WHERE s.user_id=u.id AND u.suspended_at IS NOT NULL AND s.revoked_at IS NULL;
--> statement-breakpoint
UPDATE cloud_agent_triggers t SET active=false,secret_digest='revoked',issue='rotation_required',version=t.version+1
FROM users u WHERE t.user_id=u.id AND u.suspended_at IS NOT NULL AND t.kind='webhook';
