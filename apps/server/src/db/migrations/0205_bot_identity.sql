-- One IM account may identify exactly one Bot. Never infer ownership
-- or transfer credentials, memberships or message history between accounts.
LOCK TABLE agents, users, oauth_apps IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM agents GROUP BY user_id HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'AMBIGUOUS_BOT_ACCOUNT';
  END IF;
END $$;
--> statement-breakpoint
-- Retain unmatched historical claims for operators, outside the authorization path.
CREATE TABLE bot_origin_exceptions (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  previous_parent_id uuid,
  previous_app_id uuid,
  binding_app_id uuid,
  writer_id uuid
);
--> statement-breakpoint
INSERT INTO bot_origin_exceptions(user_id, previous_parent_id, previous_app_id, binding_app_id, writer_id)
SELECT u.id, u.parent_user_id, u.oauth_app_id, a.oauth_app_id, a.buddy_user_id
FROM users u
LEFT JOIN agents a ON a.user_id=u.id
LEFT JOIN oauth_apps app ON app.id=a.oauth_app_id
LEFT JOIN buddy_identity_history h ON h.agent_id=a.id
WHERE (u.parent_user_id IS NOT NULL OR u.oauth_app_id IS NOT NULL
       OR a.oauth_app_id IS NOT NULL OR a.buddy_user_id IS NOT NULL)
  AND NOT COALESCE(u.is_bot AND u.parent_user_id=a.owner_id AND
    ((a.oauth_app_id IS NULL AND u.oauth_app_id IS NULL AND a.buddy_user_id IS NULL)
     OR (app.id IS NOT NULL AND u.oauth_app_id=app.id AND a.buddy_user_id=u.id
         AND h.reconciled IS NOT FALSE)), false);
--> statement-breakpoint
UPDATE agents SET oauth_app_id=NULL
 WHERE oauth_app_id IS NOT NULL AND user_id IN (SELECT user_id FROM bot_origin_exceptions);
--> statement-breakpoint
ALTER TABLE agents DROP COLUMN buddy_user_id,
  ADD CONSTRAINT agents_oauth_app_id_oauth_apps_id_fk FOREIGN KEY(oauth_app_id)
  REFERENCES oauth_apps(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE users DROP COLUMN parent_user_id, DROP COLUMN oauth_app_id;
--> statement-breakpoint
DROP INDEX agents_user_id_idx;
--> statement-breakpoint
CREATE UNIQUE INDEX agents_user_id_idx ON agents(user_id);
