-- Only the placement is stored here. The Studio project owns the Bot,
-- credentials, conversations, delivery history and turn queue.
ALTER TABLE cloud_harness_nodes ADD COLUMN studio jsonb;
--> statement-breakpoint
ALTER TABLE cloud_harness_leases ADD COLUMN studio_credential_hash text
  CHECK (studio_credential_hash ~ '^[0-9a-f]{64}$');
--> statement-breakpoint
CREATE TABLE cloud_studio_hostings (
  computer_id uuid NOT NULL REFERENCES cloud_computers(id) ON DELETE CASCADE,
  hosting_id uuid PRIMARY KEY REFERENCES cloud_hostings(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id text NOT NULL CHECK (project_id ~ '^[a-zA-Z0-9_-]{1,120}$'),
  bot_id text NOT NULL CHECK (bot_id ~ '^agent-[0-9a-f]{32}$'),
  intent uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  model text NOT NULL CHECK (model ~ '^openai/[A-Za-z0-9][A-Za-z0-9_.-]{0,112}$'),
  request_digest text NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (project_id,bot_id),
  UNIQUE (project_id,user_id,intent)
);
--> statement-breakpoint
CREATE UNIQUE INDEX cloud_studio_active_computer
 ON cloud_studio_hostings(computer_id) WHERE revoked_at IS NULL;
