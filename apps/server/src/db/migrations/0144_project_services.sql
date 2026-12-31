-- Project conversations share the message store. Neither a server invitation
-- nor a DM membership can grant access. Access comes from the live project.
ALTER TYPE channel_kind ADD VALUE IF NOT EXISTS 'project';
--> statement-breakpoint
ALTER TABLE channels ADD COLUMN project_key text UNIQUE;
--> statement-breakpoint
ALTER TABLE channels DROP CONSTRAINT channels_scope_check, ADD CONSTRAINT channels_scope_check CHECK (
 (kind = 'server' AND server_id IS NOT NULL AND project_key IS NULL AND dm_user_a_id IS NULL AND dm_user_b_id IS NULL AND dm_pair_key IS NULL)
 OR (kind = 'dm' AND server_id IS NULL AND project_key IS NULL AND dm_user_a_id IS NOT NULL AND dm_user_b_id IS NOT NULL AND dm_pair_key IS NOT NULL AND is_private)
 OR (kind::text = 'project' AND project_key IS NOT NULL AND server_id IS NULL AND dm_user_a_id IS NULL AND dm_user_b_id IS NULL AND dm_pair_key IS NULL AND is_private AND type = 'text')
);
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN project_request_id uuid;
--> statement-breakpoint
CREATE UNIQUE INDEX messages_project_request ON messages(channel_id,author_id,project_request_id) WHERE project_request_id IS NOT NULL;
--> statement-breakpoint
-- The pointer is per user. It confers no authority over the machine,
-- the Studio document or other participants' workspaces.
CREATE TABLE project_computers (
 project_key text NOT NULL,
 user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 computer_id uuid NOT NULL REFERENCES cloud_computers(id) ON DELETE CASCADE,
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (project_key,user_id)
);
--> statement-breakpoint
CREATE INDEX project_computers_owner ON project_computers(user_id,computer_id);
