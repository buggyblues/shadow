-- Browser-only sessions use account_browser_sessions.expires_at. The previous
-- bearer expiry cannot be recovered from a one-way token digest.
ALTER TABLE "user_sessions" ADD COLUMN "credential_expires_at" timestamptz;
