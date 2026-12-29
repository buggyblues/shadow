CREATE TABLE cloud_studio_sessions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 computer_id uuid NOT NULL REFERENCES cloud_computers(id) ON DELETE CASCADE,
 user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 challenge text NOT NULL UNIQUE,
 created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL DEFAULT now()+interval '1 hour',
 revoked_at timestamptz
);
--> statement-breakpoint
CREATE INDEX studio_project_grants ON cloud_studio_sessions(computer_id,expires_at);
--> statement-breakpoint
ALTER TABLE cloud_agent_turns ADD COLUMN studio_session_id uuid;
--> statement-breakpoint
CREATE INDEX studio_turns ON cloud_agent_turns(studio_session_id,created_at,id) WHERE studio_session_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX agent_trigger_pending ON cloud_agent_turns(trigger_id) WHERE status IN ('queued','running','saving');
