-- Preserve the pre-migration rows for operators resolving old duplicate grants.
-- Keep the original owner, and prefer the least privilege on conflicting grants.
LOCK TABLE members IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
CREATE TABLE space_membership_history (
  member_id uuid PRIMARY KEY,
  server_id uuid NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  previous_role member_role NOT NULL,
  nickname varchar(64),
  joined_at timestamptz NOT NULL
);
--> statement-breakpoint
WITH ranked AS (
 SELECT m.*,s.owner_id,
   row_number() OVER(PARTITION BY m.server_id,m.user_id ORDER BY
     CASE WHEN m.user_id=s.owner_id AND m.role='owner' THEN 0
          WHEN m.role='member' THEN 1 WHEN m.role='admin' THEN 2 ELSE 3 END,
     m.joined_at,m.id) AS ordinal
 FROM members m JOIN servers s ON s.id=m.server_id
)
INSERT INTO space_membership_history
SELECT id,server_id,user_id,role,nickname,joined_at FROM ranked
WHERE ordinal>1 OR (role='owner') IS DISTINCT FROM (owner_id=user_id);
--> statement-breakpoint
WITH ranked AS (
 SELECT m.id,row_number() OVER(PARTITION BY m.server_id,m.user_id ORDER BY
     CASE WHEN m.user_id=s.owner_id AND m.role='owner' THEN 0
          WHEN m.role='member' THEN 1 WHEN m.role='admin' THEN 2 ELSE 3 END,
     m.joined_at,m.id) AS ordinal
 FROM members m JOIN servers s ON s.id=m.server_id
)
DELETE FROM members m USING ranked r WHERE r.id=m.id AND r.ordinal>1;
--> statement-breakpoint
UPDATE members m SET role=CASE WHEN m.user_id=s.owner_id THEN 'owner'::member_role ELSE 'member'::member_role END
FROM servers s WHERE m.server_id=s.id AND (m.role='owner') IS DISTINCT FROM (m.user_id=s.owner_id);
--> statement-breakpoint
CREATE UNIQUE INDEX members_server_user_unique ON members(server_id,user_id);
--> statement-breakpoint
INSERT INTO members(server_id,user_id,role) SELECT id,owner_id,'owner' FROM servers
WHERE owner_id IS NOT NULL ON CONFLICT (server_id,user_id) DO NOTHING;
--> statement-breakpoint
DELETE FROM channel_members cm USING channels c
WHERE c.id=cm.channel_id AND c.kind='server' AND c.server_id IS NOT NULL
 AND NOT EXISTS (SELECT 1 FROM members m WHERE m.server_id=c.server_id AND m.user_id=cm.user_id);
--> statement-breakpoint
UPDATE channel_join_requests r SET status='rejected',reviewed_at=now()
FROM channels c WHERE c.id=r.channel_id AND c.kind='server' AND r.status='pending'
 AND NOT EXISTS (SELECT 1 FROM members m WHERE m.server_id=c.server_id AND m.user_id=r.user_id);
