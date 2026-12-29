ALTER TABLE channels
  ADD COLUMN is_shop_support boolean NOT NULL DEFAULT false,
  ADD COLUMN support_user_id uuid REFERENCES users(id) ON DELETE SET NULL;
--> statement-breakpoint
-- Old names used eight UUID digits. Only reattach a single, unambiguous
-- customer with a ticket submitted by that identity. Keep unclear history
-- archived for managers. Never give a guessed customer access to a thread.
WITH candidates AS (
  SELECT c.id,c.server_id,c.created_at,c.is_archived,
    CASE WHEN count(DISTINCT m.author_id)=1 THEN min(m.author_id::text)::uuid END AS customer
  FROM channels c LEFT JOIN messages m ON m.channel_id=c.id
    AND m.content LIKE '[商城客服] %'
    AND left(m.author_id::text,8)=substring(c.name from 14 for 8)
  WHERE c.kind='server' AND c.server_id IS NOT NULL
    AND (c.name ~ '^shop-support-[a-fA-F0-9]{8}(-[0-9]+)?$' OR c.topic='Shop customer support ticket')
  GROUP BY c.id
), ranked AS (
  SELECT *,row_number() OVER(PARTITION BY server_id,customer ORDER BY is_archived,created_at DESC,id) AS n
  FROM candidates
)
UPDATE channels c
SET is_shop_support=true, is_private=true,
    support_user_id=CASE WHEN r.n=1 THEN r.customer END,
    is_archived=c.is_archived OR r.customer IS NULL OR r.n<>1,
    archived_at=CASE WHEN r.customer IS NULL OR r.n<>1 THEN coalesce(c.archived_at,now()) ELSE c.archived_at END
FROM ranked r WHERE r.id=c.id;
--> statement-breakpoint
DELETE FROM channel_members cm USING channels c,servers s
WHERE c.is_shop_support AND c.id=cm.channel_id AND s.id=c.server_id
  AND cm.user_id<>s.owner_id AND cm.user_id IS DISTINCT FROM c.support_user_id;
--> statement-breakpoint
UPDATE channel_join_requests r SET status='rejected',reviewed_at=now(),reviewed_by=NULL
FROM channels c WHERE c.is_shop_support AND c.id=r.channel_id AND r.status='pending';
--> statement-breakpoint
ALTER TABLE channels ADD CONSTRAINT channels_shop_support_scope CHECK (
  (NOT is_shop_support AND support_user_id IS NULL)
  OR (is_shop_support AND kind='server' AND server_id IS NOT NULL AND is_private)
);
--> statement-breakpoint
CREATE UNIQUE INDEX channels_shop_support_customer ON channels(server_id,support_user_id)
  WHERE support_user_id IS NOT NULL;
