-- One grant namespace for proof-bearing application sessions.
ALTER TABLE cloud_studio_sessions RENAME TO cloud_application_sessions;
--> statement-breakpoint
ALTER TABLE cloud_agent_turns RENAME COLUMN studio_session_id TO application_session_id;
--> statement-breakpoint
ALTER INDEX studio_project_grants RENAME TO application_project_grants;
--> statement-breakpoint
ALTER INDEX studio_turns RENAME TO application_turns;
--> statement-breakpoint
ALTER TABLE cloud_agent_turns DROP CONSTRAINT cloud_agent_turns_origin_check;
--> statement-breakpoint
UPDATE cloud_agent_turns SET origin='application' WHERE origin='studio';
--> statement-breakpoint
ALTER TABLE cloud_agent_turns ADD CONSTRAINT cloud_agent_turns_origin_check
  CHECK (origin IN ('project','application','im','schedule','webhook'));
