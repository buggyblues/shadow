CREATE TABLE cloud_agent_triggers (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 computer_id uuid NOT NULL REFERENCES cloud_computers(id) ON DELETE CASCADE,
 user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 kind text NOT NULL CHECK(kind IN ('im','schedule','webhook')),
 prompt text NOT NULL DEFAULT '',
 interval_minutes integer,
 channel_id uuid REFERENCES channels(id) ON DELETE CASCADE,
 secret_digest text,
 active boolean NOT NULL DEFAULT true,
 version integer NOT NULL DEFAULT 1,
 next_run_at timestamptz,
 last_run_at timestamptz,
 last_turn_id uuid REFERENCES cloud_agent_turns(id) ON DELETE SET NULL,
 issue text,
 created_at timestamptz NOT NULL DEFAULT now(),
 CHECK ((kind='im')=(channel_id IS NOT NULL)),
 CHECK ((kind='webhook')=(secret_digest IS NOT NULL)),
 CHECK ((kind='schedule')=(interval_minutes IS NOT NULL)),
 CHECK (interval_minutes IS NULL OR interval_minutes BETWEEN 5 AND 10080),
 CHECK ((kind='schedule' AND active)=(next_run_at IS NOT NULL)),
 CHECK ((kind='im')=(prompt=''))
);
--> statement-breakpoint
CREATE UNIQUE INDEX agent_room_link ON cloud_agent_triggers(user_id,channel_id) WHERE kind='im';
--> statement-breakpoint
CREATE UNIQUE INDEX agent_project_room ON cloud_agent_triggers(computer_id) WHERE kind='im';
--> statement-breakpoint
CREATE INDEX agent_schedule_due ON cloud_agent_triggers(next_run_at) WHERE active AND kind='schedule';
--> statement-breakpoint
CREATE INDEX agent_triggers_project ON cloud_agent_triggers(computer_id);
--> statement-breakpoint
ALTER TABLE cloud_agent_turns ADD COLUMN trigger_id uuid;
--> statement-breakpoint
ALTER TABLE cloud_agent_turns ADD COLUMN message_id uuid;
