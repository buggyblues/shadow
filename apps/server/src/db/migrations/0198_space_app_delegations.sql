-- Existing short-lived tokens and remembered consents have no source proof.
-- Leave them available for audit and require fresh authorization on next use.
ALTER TABLE space_app_command_tokens ADD COLUMN authority text;
--> statement-breakpoint
ALTER TABLE space_app_command_consents ADD COLUMN authority text;
--> statement-breakpoint
CREATE INDEX space_app_token_expiry ON space_app_command_tokens(expires_at);
