-- Account sign-in is independent from commerce, public creator roles and
-- presence. Display names (including the old "[deleted]") prove nothing.
ALTER TABLE users ADD COLUMN suspended_at timestamptz;
--> statement-breakpoint
CREATE OR REPLACE VIEW platform_account_sessions AS
 SELECT s.id::text AS id,p.actor_id,b.digest,b.expires_at
 FROM account_browser_sessions b JOIN user_sessions s ON s.id=b.session_id
 JOIN account_profiles p ON p.user_id=s.user_id
 JOIN users u ON u.id=p.user_id
 WHERE s.revoked_at IS NULL AND NOT u.is_bot AND u.suspended_at IS NULL AND b.expires_at>statement_timestamp();
