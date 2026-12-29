-- Keep messages, sessions, rental ownership and agents.user_id stable. A legacy
-- OAuth writer is associated only by its explicit parent and app binding.
LOCK TABLE agents,users,members,channel_members IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
CREATE TABLE buddy_identity_history (
 agent_id uuid PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
 previous_user_id uuid NOT NULL,
 user_id uuid NOT NULL,
 owner_id uuid NOT NULL,
 app_id uuid,
 reconciled boolean NOT NULL,
 previous_grants jsonb NOT NULL DEFAULT '[]'::jsonb
);
--> statement-breakpoint
INSERT INTO buddy_identity_history(agent_id,previous_user_id,user_id,owner_id,app_id,reconciled)
SELECT a.id,a.buddy_user_id,a.user_id,a.owner_id,a.oauth_app_id,
 COALESCE(old.is_bot AND current_bot.is_bot AND old.parent_user_id=a.owner_id
   AND old.oauth_app_id=a.oauth_app_id AND app.id IS NOT NULL
   AND (current_bot.oauth_app_id IS NULL OR current_bot.oauth_app_id=a.oauth_app_id)
   AND (current_bot.parent_user_id IS NULL OR current_bot.parent_user_id=a.owner_id)
   AND NOT EXISTS(SELECT 1 FROM agents other WHERE other.id<>a.id
     AND (other.user_id IN (a.buddy_user_id,a.user_id) OR other.buddy_user_id IN (a.user_id,a.buddy_user_id))),false)
 FROM agents a
 LEFT JOIN users old ON old.id=a.buddy_user_id
 JOIN users current_bot ON current_bot.id=a.user_id
 LEFT JOIN oauth_apps app ON app.id=a.oauth_app_id
 WHERE a.buddy_user_id IS NOT NULL AND a.buddy_user_id<>a.user_id;
--> statement-breakpoint
UPDATE users u SET parent_user_id=h.owner_id,oauth_app_id=h.app_id
 FROM buddy_identity_history h WHERE u.id=h.user_id AND h.reconciled;
--> statement-breakpoint
UPDATE agents a SET buddy_user_id=CASE WHEN h.reconciled THEN h.user_id ELSE NULL END
 FROM buddy_identity_history h WHERE a.id=h.agent_id;
--> statement-breakpoint
-- No private rooms, elevated roles, project memberships, DMs or support grants.
-- An existing ordinary membership also needs a current Buddy admission rule.
CREATE TEMP TABLE buddy_space_transfer ON COMMIT DROP AS
SELECT h.previous_user_id,h.user_id,m.server_id,m.joined_at
FROM buddy_identity_history h JOIN agents a ON a.id=h.agent_id
 JOIN members m ON m.user_id=h.previous_user_id
WHERE h.reconciled AND m.role='member'
 AND (a.config->>'buddyMode'='shareable'
    OR (jsonb_typeof(coalesce(a.config->'allowedServerIds',a.config->'serverWhitelist'))='array'
       AND coalesce(a.config->'allowedServerIds',a.config->'serverWhitelist') ? (m.server_id::text)));
--> statement-breakpoint
INSERT INTO members(server_id,user_id,role,joined_at)
 SELECT server_id,user_id,'member',joined_at FROM buddy_space_transfer
 ON CONFLICT (server_id,user_id) DO NOTHING;
--> statement-breakpoint
INSERT INTO channel_members(channel_id,user_id,joined_at)
 SELECT cm.channel_id,t.user_id,cm.joined_at FROM buddy_space_transfer t
 JOIN channel_members cm ON cm.user_id=t.previous_user_id
 JOIN channels c ON c.id=cm.channel_id AND c.server_id=t.server_id
 WHERE c.kind='server' AND NOT c.is_private AND NOT c.is_archived AND NOT c.is_shop_support
   AND c.name NOT LIKE 'space-app:%' AND (c.topic IS NULL OR c.topic NOT LIKE 'shadow:buddy-inbox:%')
 ON CONFLICT (channel_id,user_id) DO NOTHING;
--> statement-breakpoint
-- Retire duplicate ordinary grants after saving their exact old scope.
-- Keep elevated roles and all unverified associations unchanged.
UPDATE buddy_identity_history h SET previous_grants=COALESCE((
 SELECT jsonb_agg(jsonb_build_object('space',m.server_id,'joinedAt',m.joined_at,
 'channels',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',cm.channel_id,'joinedAt',cm.joined_at))
   FROM channel_members cm JOIN channels c ON c.id=cm.channel_id
   WHERE cm.user_id=m.user_id AND c.kind='server' AND c.server_id=m.server_id),'[]'::jsonb)))
 FROM members m WHERE m.user_id=h.previous_user_id AND m.role='member'
),'[]'::jsonb) WHERE h.reconciled;
--> statement-breakpoint
DELETE FROM channel_members cm USING channels c,members m,buddy_identity_history h
 WHERE cm.user_id=h.previous_user_id AND h.reconciled AND c.id=cm.channel_id AND c.kind='server'
   AND m.server_id=c.server_id AND m.user_id=cm.user_id AND m.role='member';
--> statement-breakpoint
DELETE FROM members m USING buddy_identity_history h
 WHERE h.reconciled AND m.user_id=h.previous_user_id AND m.role='member';
--> statement-breakpoint
ALTER TABLE agents ADD CONSTRAINT buddy_single_writer CHECK (buddy_user_id IS NULL OR buddy_user_id=user_id);
