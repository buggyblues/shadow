-- Keep the last explicit decision per user and client. Never union permissions
-- from racing approvals. Do not keep access which the final decision removed.
WITH ranked AS (
 SELECT id,row_number() OVER(PARTITION BY user_id,app_id ORDER BY updated_at DESC,created_at DESC,id DESC) AS position
 FROM oauth_consents
)
DELETE FROM oauth_consents WHERE id IN (SELECT id FROM ranked WHERE position>1);
--> statement-breakpoint
CREATE UNIQUE INDEX oauth_consent_user_app ON oauth_consents(user_id,app_id);
--> statement-breakpoint
DELETE FROM oauth_access_tokens t
 WHERE NOT EXISTS (
   SELECT 1 FROM oauth_consents c JOIN oauth_apps a ON a.id=c.app_id
   WHERE a.is_active AND c.app_id=t.app_id AND c.user_id=t.user_id
   AND string_to_array(t.scope,' ') <@ string_to_array(c.scope,' ')
 );
--> statement-breakpoint
DELETE FROM oauth_authorization_codes t
 WHERE t.used OR t.expires_at <= now() OR NOT EXISTS (
   SELECT 1 FROM oauth_consents c JOIN oauth_apps a ON a.id=c.app_id
   WHERE a.is_active AND c.app_id=t.app_id AND c.user_id=t.user_id
   AND string_to_array(t.scope,' ') <@ string_to_array(c.scope,' ')
 );
--> statement-breakpoint
-- Preserve the remaining in-flight codes for their short validity window.
UPDATE oauth_authorization_codes
SET code='sha256:' || encode(sha256(convert_to(code,'UTF8')),'hex')
WHERE code NOT LIKE 'sha256:%';
