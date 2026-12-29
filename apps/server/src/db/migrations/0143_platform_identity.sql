-- The creative service is deployed in the same PostgreSQL namespace as the
-- account service. It reads live projections, never a password or refresh token.
ALTER TABLE account_profiles ADD COLUMN actor_id text GENERATED ALWAYS AS (user_id::text) STORED UNIQUE,
 ADD COLUMN role text NOT NULL DEFAULT 'member' CHECK (role IN ('member','curator','admin'));
--> statement-breakpoint
CREATE VIEW platform_creators AS
 SELECT p.actor_id AS id,p.handle,p.role,jsonb_build_object(
  'id',p.actor_id,'name',coalesce(nullif(trim(u.display_name),''),u.username),
  'handle',p.handle,'bio',p.bio,'links',p.links,'tags',p.tags,
  'avatarUrl',CASE WHEN u.avatar_url ~ '^/api/v1/media/media-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/thumbnail$' OR u.avatar_url ~ '^/api/avatars/[a-zA-Z0-9_-]+$' THEN u.avatar_url ELSE NULL END,
  'createdAt',extract(epoch FROM u.created_at),
  'updatedAt',extract(epoch FROM greatest(u.updated_at,p.updated_at))) AS payload
 FROM account_profiles p JOIN users u ON u.id=p.user_id WHERE NOT u.is_bot;
--> statement-breakpoint
CREATE VIEW platform_account_sessions AS
 SELECT s.id::text AS id,p.actor_id,b.digest,b.expires_at
 FROM account_browser_sessions b JOIN user_sessions s ON s.id=b.session_id
 JOIN account_profiles p ON p.user_id=s.user_id
 JOIN users u ON u.id=p.user_id
 WHERE s.revoked_at IS NULL AND NOT u.is_bot AND b.expires_at>statement_timestamp();
