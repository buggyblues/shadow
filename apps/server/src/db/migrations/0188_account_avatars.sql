CREATE TABLE account_avatars (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content_ref text NOT NULL,
  legacy_subject uuid,
  legacy_source text CHECK (legacy_source IN ('user','space')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT account_avatars_origin CHECK ((legacy_subject IS NULL) = (legacy_source IS NULL))
);
--> statement-breakpoint
CREATE INDEX account_avatar_owner ON account_avatars(user_id);
--> statement-breakpoint
CREATE INDEX account_avatar_ref ON account_avatars USING hash(content_ref);
--> statement-breakpoint
-- Snapshot only identity images which were already public at cutover. Ordinary
-- attachments referenced later cannot be promoted by writing a profile URL.
INSERT INTO account_avatars(user_id, content_ref, legacy_subject, legacy_source)
 SELECT id, regexp_replace(avatar_url, '^/api/media/avatar/', '/'), id, 'user'
 FROM users WHERE avatar_url ~ '^(/api/media/avatar)?/[A-Za-z0-9._-]+/(avatars|uploads)/[^?#]+$'
 UNION ALL
 SELECT owner_id, regexp_replace(icon_url, '^/api/media/avatar/', '/'), id, 'space'
 FROM servers WHERE icon_url ~ '^(/api/media/avatar)?/[A-Za-z0-9._-]+/(avatars|uploads)/[^?#]+$';
--> statement-breakpoint
-- Stable identity URLs are understood by both the account API and its
-- platform_creators projection. Keep the old storage reference for delivery.
UPDATE users u SET avatar_url='/api/avatars/' || a.id::text
 FROM account_avatars a
 WHERE a.legacy_source='user' AND a.legacy_subject=u.id
 AND a.content_ref=regexp_replace(u.avatar_url, '^/api/media/avatar/', '/');
